import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  Brackets,
  DataSource,
  EntityManager,
  In,
  Repository,
  SelectQueryBuilder,
} from 'typeorm';
import {
  StockUnit,
  StockUnitKind,
  StockUnitStatus,
} from './entities/stock-unit.entity.js';
import { Stock } from './entities/stock.entity.js';
import { PurchaseBoxLine } from '../purchases/entities/purchase-box-line.entity.js';
import { PurchaseOrder } from '../purchases/entities/purchase-order.entity.js';
import { PurchaseOrderItem } from '../purchases/entities/purchase-order-item.entity.js';
import { SizeCurveItem } from '../catalogs/entities/size-curve-item.entity.js';
import { ProductVariant } from '../products/entities/product-variant.entity.js';
import { MovementType } from '../common/enums/movement-type.enum.js';
import { PurchaseOrderStatus } from '../common/enums/purchase-order-status.enum.js';
import { buildStockBarcode, withCheckDigit } from './barcode.util.js';
import { retryOnUniqueViolation } from '../common/utils/db-errors.util.js';
import { StockUnitContent } from './entities/stock-unit-content.entity.js';
import {
  AperturaImposible,
  repartoDeLaApertura,
  type RenglonDeTalla,
} from './apertura-parcial.js';
import { codigosDerivados } from './codigo-del-par.js';
import { AlcanceRecosteo } from './dto/recostear.dto.js';
import {
  StockUnitEvent,
  StockUnitEventType,
} from './entities/stock-unit-event.entity.js';
import { SaleItem } from '../pos/entities/sale-item.entity.js';
import { Product } from '../products/entities/product.entity.js';
import { ProductsService } from '../products/products.service.js';
import { Size } from '../catalogs/entities/size.entity.js';
import { Color } from '../catalogs/entities/color.entity.js';
import { Warehouse } from './entities/warehouse.entity.js';
import { armarFamilia, type Familia } from './familia-del-codigo.js';
import { Stand } from './entities/stand.entity.js';
import { StoreSettings } from '../storefront/entities/store-settings.entity.js';
import { Shelf } from './entities/shelf.entity.js';
import { sortSizes } from './box-description.js';
import { cuantoBajaLaExistencia } from './baja-de-codigo.js';
import {
  StockLedgerService,
  type MotivoMovimiento,
} from './ledger/stock-ledger.service.js';
import { IntakeBoxesDto, TransferUnitsDto } from './dto/stock-unit.dto.js';
import {
  codigosDeLaApertura,
  paresDeLaCaja,
  type TramoDelDia as TramoDeEtiquetas,
} from './reparto-de-pares.js';
import {
  ConsecutivoAgotadoError,
  explicarConsecutivoAgotado,
} from './consecutivo-del-dia.js';
import { PurchaseBoxesService } from '../purchases/purchase-boxes.service.js';

/** Identificadores que llegan por query string: se validan antes de consultar. */
/**
 * Tramo de «orden de compra» reservado para lo que entra sin compra. Ninguna
 * orden real lo usa: el consecutivo de una orden empieza en 1.
 */
const INTAKE_ORDER_SEQUENCE = 0;

/** Origen de los movimientos y eventos del ingreso directo. */
const INTAKE_REFERENCE = 'STOCK_UNIT_INTAKE';

/** Por qué un código no se puede mover, en palabras de la bodega. */
const DESCRIPCION_DE_ESTADO: Record<StockUnitStatus, string> = {
  [StockUnitStatus.IN_STOCK]: 'está disponible',
  [StockUnitStatus.SOLD]: 'ya se vendió',
  [StockUnitStatus.CONSIGNED]: 'está en la calle, en consignación',
  [StockUnitStatus.TRANSFERRED]: 'va en camino a otra bodega',
  [StockUnitStatus.WRITTEN_OFF]: 'fue dado de baja',
  [StockUnitStatus.SPLIT]: 'es una caja que ya se abrió: traslada sus pares',
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class StockUnitsService {
  constructor(
    @InjectRepository(StockUnit)
    private readonly unitRepo: Repository<StockUnit>,
    @InjectRepository(SizeCurveItem)
    private readonly curveItemRepo: Repository<SizeCurveItem>,
    @InjectRepository(StockUnitContent)
    private readonly contentRepo: Repository<StockUnitContent>,
    @InjectRepository(StockUnitEvent)
    private readonly eventRepo: Repository<StockUnitEvent>,
    @InjectRepository(SaleItem)
    private readonly saleItemRepo: Repository<SaleItem>,
    private readonly dataSource: DataSource,
    private readonly ledger: StockLedgerService,
    // Para el costo puesto en bodega al recibir la orden entera: el mismo
    // reparto de fletes que usa el recibo de a uno, no una copia.
    private readonly boxes: PurchaseBoxesService,
    // Para crear la variante de una talla que aparece al abrir la caja. Es el
    // único punto que sabe crear variantes (SKU y código libres, catálogo de
    // talla y color); duplicarlo acá era volver a tener dos.
    private readonly products: ProductsService,
  ) {}

  /**
   * Consecutivo numérico de la orden, para el código de barras.
   * Se toma de los dígitos finales de `orderNumber` (OC-000029 -> 29).
   */
  private orderSequence(orderNumber: string): number {
    const digits = (orderNumber || '').replace(/\D/g, '');
    return digits ? Number(digits.slice(-4)) : 0;
  }

  /**
   * Recibe (detalla) un renglón de compra: convierte sus cajas en bultos
   * físicos con código de barras y suma el inventario.
   *
   * Es el equivalente a "detallar" del sistema anterior, con dos diferencias:
   * se puede recibir parcialmente, y queda registrado el movimiento de stock
   * para poder revertirlo.
   */
  /**
   * Recibe **toda** la orden de una vez.
   *
   * Recibirla renglón por renglón es lo que la tienda venía haciendo: abrir un
   * diálogo, confirmar, esperar, y otra vez —cuarenta veces en una importación—.
   * Acá se recorren los renglones con cajas pendientes y se reciben todos.
   *
   * Cada renglón va en **su propia transacción**, a propósito: si el número 30
   * falla —se acabaron los códigos del día, por ejemplo— los 29 anteriores ya
   * quedaron recibidos y no hay que empezar de cero. Lo que falló se devuelve
   * con su motivo, para poder terminarlo a mano.
   *
   * El costo puesto en bodega se calcula acá y no lo manda la pantalla: es el
   * mismo que usa el recibo de a uno, con sus fletes ya repartidos, y dejarlo
   * en manos de quien llama era la puerta por la que entraba un costo sin
   * fletes al inventario.
   */
  async receiveAllBoxLines(
    orderId: string,
    dto: { standId?: string; warehouseId?: string },
    userId: string,
    tenantId: string,
  ): Promise<{
    renglones: number;
    cajas: number;
    unidades: number;
    fallos: { consecutivo: number; producto: string; motivo: string }[];
  }> {
    const lineas = await this.dataSource.getRepository(PurchaseBoxLine).find({
      where: { purchaseOrderId: orderId, tenantId, isActive: true },
      order: { consecutive: 'ASC' },
    });
    const pendientes = lineas.filter((l) => l.boxes - l.boxesReceived > 0);
    if (pendientes.length === 0) {
      throw new BadRequestException(
        'Esta compra ya está recibida: no quedan cajas pendientes.',
      );
    }

    // El costo con fletes, el mismo que se manda al recibir de a uno.
    const landed = await this.boxes.getLandedCost(orderId, tenantId);
    const costoPorLinea = new Map<string, number>(
      landed.lines.map((l) => [l.id, Number(l.landedUnitCost)]),
    );

    let renglones = 0;
    let cajas = 0;
    let unidades = 0;
    const fallos: { consecutivo: number; producto: string; motivo: string }[] =
      [];

    for (const linea of pendientes) {
      const porRecibir = linea.boxes - linea.boxesReceived;
      try {
        const creados = await this.receiveBoxLine(
          linea.id,
          {
            boxes: porRecibir,
            ...(dto.standId ? { standId: dto.standId } : {}),
            ...(dto.warehouseId ? { warehouseId: dto.warehouseId } : {}),
            ...(costoPorLinea.has(linea.id)
              ? { landedUnitCost: costoPorLinea.get(linea.id) }
              : {}),
          },
          userId,
          tenantId,
        );
        renglones += 1;
        cajas += creados.length;
        unidades += creados.reduce((n, u) => n + Number(u.quantity), 0);
      } catch (error) {
        // No se corta: lo que sí se puede recibir, se recibe. Lo que no, se
        // dice con nombre y renglón para poder terminarlo a mano.
        fallos.push({
          consecutivo: linea.consecutive,
          producto: linea.productId,
          motivo: error instanceof Error ? error.message : 'No se pudo recibir',
        });
      }
    }

    return { renglones, cajas, unidades, fallos };
  }

  async receiveBoxLine(
    boxLineId: string,
    dto: {
      boxes?: number;
      warehouseId?: string;
      standId?: string;
      landedUnitCost?: number;
    },
    userId: string,
    tenantId: string,
  ): Promise<StockUnit[]> {
    return retryOnUniqueViolation(async () =>
      this.dataSource.transaction(async (m) => {
        // El renglón es la raíz del bloqueo: dos recepciones simultáneas no
        // pueden calcular el mismo pendiente ni emitir los mismos códigos.
        const line = await m
          .getRepository(PurchaseBoxLine)
          .createQueryBuilder('line')
          .setLock('pessimistic_write')
          .where('line.id = :boxLineId', { boxLineId })
          .andWhere('line.tenantId = :tenantId', { tenantId })
          .getOne();
        if (!line)
          throw new NotFoundException('Renglón de compra no encontrado');
        if (!line.isActive) {
          throw new BadRequestException('El renglón está inactivo.');
        }
        const pending = line.boxes - line.boxesReceived;
        const toReceive = dto.boxes ?? pending;
        if (toReceive <= 0) {
          throw new BadRequestException('No hay cajas pendientes por recibir.');
        }
        if (toReceive > pending) {
          throw new BadRequestException(
            `Solo quedan ${pending} caja(s) por recibir en este renglón.`,
          );
        }
        const order = await m.getRepository(PurchaseOrder).findOne({
          where: { id: line.purchaseOrderId, tenantId },
        });
        if (!order)
          throw new NotFoundException('Orden de compra no encontrada');
        const warehouseId = dto.warehouseId ?? order.warehouseId;
        if (!warehouseId) {
          throw new BadRequestException('Falta indicar la bodega de destino.');
        }
        const orderSeq = this.orderSequence(order.orderNumber);
        const cost = dto.landedUnitCost ?? Number(line.unitCost);
        const units: StockUnit[] = [];
        const today = new Date();
        // Una caja contiene varias tallas, pero la venta necesita una variante
        // para convivir con el stock agregado (ver `equivalentVariant`).
        const variant = await this.equivalentVariant(
          m,
          line.productId,
          line.colorId,
          tenantId,
        );

        const curveItems = line.sizeCurveId
          ? await m.getRepository(SizeCurveItem).find({
              where: { curveId: line.sizeCurveId, tenantId },
            })
          : [];
        const contentVariantBySize = await this.variantsBySize(
          m,
          {
            productId: line.productId,
            colorId: line.colorId,
            sizeIds: curveItems.map((item) => item.sizeId),
          },
          tenantId,
        );

        const barcodePrefix = buildStockBarcode({
          date: today,
          orderSequence: orderSeq,
          lineConsecutive: line.consecutive,
          unitSequence: 0,
        }).slice(0, 13);
        let barcodeSequence = await this.nextUnitSequence(
          barcodePrefix,
          tenantId,
          m,
        );

        for (let i = 0; i < toReceive; i++) {
          const boxSequence = line.boxesReceived + i + 1;
          const body = buildStockBarcode({
            date: today,
            orderSequence: orderSeq,
            lineConsecutive: line.consecutive,
            unitSequence: barcodeSequence,
          });
          barcodeSequence++;
          units.push(
            m.getRepository(StockUnit).create({
              barcode: withCheckDigit(body),
              kind: StockUnitKind.BOX,
              status: StockUnitStatus.IN_STOCK,
              productId: line.productId,
              variantId: variant.id,
              colorId: line.colorId,
              sizeId: null,
              warehouseId,
              standId: dto.standId ?? null,
              quantity: line.unitsPerBox,
              cost,
              purchaseBoxLineId: line.id,
              boxSequence,
              pairSequence: null,
              tenantId,
            }),
          );
        }

        const saved = await m.getRepository(StockUnit).save(units);

        if (curveItems.length > 0) {
          await m.getRepository(StockUnitContent).save(
            saved.flatMap((box) =>
              curveItems.map((item) =>
                m.getRepository(StockUnitContent).create({
                  boxUnitId: box.id,
                  sizeId: item.sizeId,
                  variantId: contentVariantBySize.get(item.sizeId)?.id ?? null,
                  expectedQuantity: item.quantity,
                  actualQuantity: item.quantity,
                  tenantId,
                }),
              ),
            ),
          );
        }

        await m.getRepository(StockUnitEvent).save(
          saved.map((box) =>
            m.getRepository(StockUnitEvent).create({
              stockUnitId: box.id,
              eventType: StockUnitEventType.RECEIVED,
              fromStatus: null,
              toStatus: StockUnitStatus.IN_STOCK,
              referenceType: 'PURCHASE_BOX_LINE',
              referenceId: line.id,
              userId,
              metadata: {
                barcode: box.barcode,
                quantity: box.quantity,
                warehouseId,
              },
              tenantId,
            }),
          ),
        );

        // El renglón lleva su propio contador para poder recibir por partes.
        await m
          .getRepository(PurchaseBoxLine)
          .update(
            { id: line.id, tenantId },
            { boxesReceived: line.boxesReceived + toReceive },
          );

        await this.applyStockDelta(
          m,
          {
            variantId: variant.id,
            warehouseId,
            quantity: toReceive * line.unitsPerBox,
            userId,
            tenantId,
            // Sin esto el movimiento quedaba como «ajuste» y sin referencia:
            // en el historial, una compra recibida por cajas no se distinguía
            // de una corrección hecha a mano.
            referenceType: 'PURCHASE_BOX_LINE',
            referenceId: line.id,
            notes: `Recepción de ${toReceive} caja(s) · renglón #${line.consecutive}`,
          },
          MovementType.IN,
        );

        const boxLines = await m.getRepository(PurchaseBoxLine).find({
          where: { purchaseOrderId: order.id, tenantId, isActive: true },
        });
        const classicItems = await m.getRepository(PurchaseOrderItem).find({
          where: { purchaseOrderId: order.id, tenantId },
        });
        const receivedByLine = new Map(
          boxLines.map((candidate) => [
            candidate.id,
            candidate.id === line.id
              ? line.boxesReceived + toReceive
              : candidate.boxesReceived,
          ]),
        );
        const hasLines = boxLines.length > 0 || classicItems.length > 0;
        const allReceived =
          hasLines &&
          boxLines.every(
            (candidate) =>
              (receivedByLine.get(candidate.id) ?? 0) >= candidate.boxes,
          ) &&
          classicItems.every(
            (item) => item.quantityReceived >= item.quantityOrdered,
          );
        const someReceived =
          boxLines.some(
            (candidate) => (receivedByLine.get(candidate.id) ?? 0) > 0,
          ) || classicItems.some((item) => item.quantityReceived > 0);
        if (allReceived) order.status = PurchaseOrderStatus.RECEIVED;
        else if (someReceived) order.status = PurchaseOrderStatus.PARTIAL;
        await m.getRepository(PurchaseOrder).save(order);

        return saved;
      }),
    );
  }

  /**
   * Ingresa cajas que **ya están en la bodega**, sin orden de compra.
   *
   * Hasta ahora una caja solo podía nacer de un renglón de compra, y eso deja
   * fuera el caso más común al arrancar: la mercancía ya está ahí, el
   * proveedor ya cobró y no hay compra que registrar. Había que inventarse una
   * orden ficticia para poder etiquetar lo que uno ya tiene.
   *
   * Las cajas que entran por aquí son iguales a las de una compra —mismo
   * código de 16 dígitos, mismas etiquetas, mismo contenido por curva—. Lo
   * único que cambia es que no cuelgan de un proveedor, y por eso el código
   * lleva `0000` donde iría el consecutivo de la orden.
   */
  async intakeBoxes(
    dto: IntakeBoxesDto,
    userId: string,
    tenantId: string,
  ): Promise<StockUnit[]> {
    return retryOnUniqueViolation(async () =>
      this.dataSource.transaction(async (m) => {
        const settings = await m
          .getRepository(StoreSettings)
          .findOne({ where: { tenantId } });
        if (!settings?.unitTrackingEnabled) {
          throw new BadRequestException(
            'El inventario por cajas está apagado en esta tienda. Actívalo en Configuración antes de ingresar cajas.',
          );
        }

        const product = await m
          .getRepository(Product)
          .findOne({ where: { id: dto.productId, tenantId } });
        if (!product) throw new NotFoundException('Producto no encontrado');

        const warehouse = await m
          .getRepository(Warehouse)
          .findOne({ where: { id: dto.warehouseId, tenantId } });
        if (!warehouse) throw new NotFoundException('Bodega no encontrada');

        if (dto.standId) {
          const stand = await m
            .getRepository(Stand)
            .findOne({ where: { id: dto.standId, tenantId } });
          if (!stand) throw new NotFoundException('Estante no encontrado');
        }

        const curveItems = dto.sizeCurveId
          ? await m
              .getRepository(SizeCurveItem)
              .find({ where: { curveId: dto.sizeCurveId, tenantId } })
          : [];
        if (dto.sizeCurveId && curveItems.length === 0) {
          throw new BadRequestException(
            'La curva elegida no tiene tallas cargadas.',
          );
        }

        // Con curva manda el surtido: es lo que la caja trae de verdad. Sin
        // curva hay que decir cuántas unidades vienen, porque si no el
        // inventario que suma esta caja sería una adivinanza.
        const unitsPerBox = curveItems.length
          ? curveItems.reduce((total, item) => total + item.quantity, 0)
          : (dto.unitsPerBox ?? 0);
        if (unitsPerBox <= 0) {
          throw new BadRequestException(
            'Indica cuántas unidades trae cada caja, o elige una curva de tallas.',
          );
        }

        const variant = await this.equivalentVariant(
          m,
          dto.productId,
          dto.colorId ?? null,
          tenantId,
        );
        const contentVariantBySize = await this.variantsBySize(
          m,
          {
            productId: dto.productId,
            colorId: dto.colorId ?? null,
            sizeIds: curveItems.map((item) => item.sizeId),
          },
          tenantId,
        );

        const today = new Date();
        // El mismo reparto que usa el ledger, y por el mismo motivo: cada
        // ingreso se llevaba un renglón entero aunque metiera una sola caja,
        // así que el día se acababa a los 999 ingresos con los 999 puestos de
        // cada renglón vacíos. Y un ingreso de más de 999 cajas ya no hay que
        // partirlo a mano: se reparte solo.
        const tramos = await this.ledger.reservarEtiquetas(
          m,
          today,
          tenantId,
          dto.boxes,
        );

        const unitRepo = m.getRepository(StockUnit);
        const units: StockUnit[] = [];
        let indiceDeCaja = 0;
        for (const tramo of tramos) {
          for (let j = 0; j < tramo.cuantas; j++) {
            const body = buildStockBarcode({
              date: today,
              orderSequence: INTAKE_ORDER_SEQUENCE,
              lineConsecutive: tramo.renglon,
              unitSequence: tramo.desdeUnidad + j,
            });
            indiceDeCaja++;
            units.push(
              unitRepo.create({
                barcode: withCheckDigit(body),
                kind: StockUnitKind.BOX,
                status: StockUnitStatus.IN_STOCK,
                productId: dto.productId,
                variantId: variant.id,
                colorId: dto.colorId ?? null,
                sizeId: null,
                warehouseId: dto.warehouseId,
                standId: dto.standId ?? null,
                quantity: unitsPerBox,
                cost: dto.unitCost ?? 0,
                purchaseBoxLineId: null,
                boxSequence: indiceDeCaja,
                pairSequence: null,
                tenantId,
              }),
            );
          }
        }
        const saved = await unitRepo.save(units);

        if (curveItems.length > 0) {
          const contentRepo = m.getRepository(StockUnitContent);
          await contentRepo.save(
            saved.flatMap((box) =>
              curveItems.map((item) =>
                contentRepo.create({
                  boxUnitId: box.id,
                  sizeId: item.sizeId,
                  variantId: contentVariantBySize.get(item.sizeId)?.id ?? null,
                  expectedQuantity: item.quantity,
                  actualQuantity: item.quantity,
                  tenantId,
                }),
              ),
            ),
          );
        }

        const eventRepo = m.getRepository(StockUnitEvent);
        await eventRepo.save(
          saved.map((box) =>
            eventRepo.create({
              stockUnitId: box.id,
              eventType: StockUnitEventType.RECEIVED,
              fromStatus: null,
              toStatus: StockUnitStatus.IN_STOCK,
              referenceType: INTAKE_REFERENCE,
              referenceId: null,
              userId,
              metadata: {
                barcode: box.barcode,
                quantity: box.quantity,
                warehouseId: dto.warehouseId,
                notes: dto.notes ?? null,
              },
              tenantId,
            }),
          ),
        );

        const motivo = dto.notes?.trim();
        await this.applyStockDelta(
          m,
          {
            variantId: variant.id,
            warehouseId: dto.warehouseId,
            quantity: dto.boxes * unitsPerBox,
            userId,
            tenantId,
            notes: motivo
              ? `Ingreso directo de ${dto.boxes} caja(s) · ${motivo}`
              : `Ingreso directo de ${dto.boxes} caja(s)`,
            referenceType: INTAKE_REFERENCE,
          },
          MovementType.IN,
        );

        return saved;
      }),
    );
  }

  /**
   * Traslada cajas o pares a otra bodega, moviendo **el bulto y su
   * inventario juntos**.
   *
   * El traslado de siempre (`transferStock`) mueve el agregado por variante y
   * no toca el bulto: la caja seguía figurando en la bodega de origen, que
   * quedaba en cero con una caja encima, y al intentar abrirla saltaba «el
   * stock agregado de la caja no alcanza». Acá se mueven las dos cosas.
   *
   * El bulto **no pasa por `TRANSFERRED`**: ese estado significa «va en
   * camino» y lo usa la remisión con confirmación de recepción
   * (`InternalRequest`). Un traslado directo llega en el mismo acto, así que
   * la caja sigue disponible y solo cambia de bodega. Si se marcara en
   * tránsito, en el destino no se podría vender.
   */
  async transferUnits(
    dto: TransferUnitsDto,
    userId: string,
    tenantId: string,
  ): Promise<StockUnit[]> {
    return this.dataSource.transaction(async (m) => {
      const destino = await m
        .getRepository(Warehouse)
        .findOne({ where: { id: dto.toWarehouseId, tenantId } });
      if (!destino) throw new NotFoundException('Bodega destino no encontrada');

      if (dto.toStandId) {
        // El estante tiene que ser de la bodega a la que llega: si no, la
        // etiqueta diría que está en un pasillo de la otra sede.
        const stand = await m
          .getRepository(Stand)
          .createQueryBuilder('stand')
          .innerJoin(Shelf, 'shelf', 'shelf.id = stand.shelfId')
          .where('stand.id = :standId', { standId: dto.toStandId })
          .andWhere('stand.tenantId = :tenantId', { tenantId })
          .andWhere('shelf.warehouse_id = :warehouseId', {
            warehouseId: dto.toWarehouseId,
          })
          .getOne();
        if (!stand) {
          throw new BadRequestException(
            'El estante elegido no pertenece a la bodega destino.',
          );
        }
      }

      const unitRepo = m.getRepository(StockUnit);
      const units = await unitRepo
        .createQueryBuilder('unit')
        .setLock('pessimistic_write')
        .where('unit.id IN (:...ids)', { ids: dto.ids })
        .andWhere('unit.tenantId = :tenantId', { tenantId })
        .getMany();
      if (units.length !== dto.ids.length) {
        throw new NotFoundException(
          'Alguno de los códigos no existe en esta tienda.',
        );
      }

      const motivo = dto.notes?.trim();

      for (const unit of units) {
        if (unit.status !== StockUnitStatus.IN_STOCK) {
          throw new BadRequestException(
            `El código ${unit.barcode} no está disponible para trasladar: ${DESCRIPCION_DE_ESTADO[unit.status]}.`,
          );
        }
        if (unit.warehouseId === dto.toWarehouseId) {
          throw new BadRequestException(
            `El código ${unit.barcode} ya está en esa bodega.`,
          );
        }
        if (!unit.variantId) {
          throw new BadRequestException(
            `El código ${unit.barcode} no tiene variante asociada y no se puede mover su inventario.`,
          );
        }

        const origenId = unit.warehouseId;
        const cantidad = Number(unit.quantity);

        // Mover este bulto es un traslado como cualquier otro: la existencia
        // y el código viajan juntos, y el código se conserva. El ledger
        // bloquea la fila de origen y rechaza el traslado si no alcanza.
        const nota = motivo
          ? `Traslado de ${unit.barcode} · ${motivo}`
          : `Traslado de ${unit.barcode}`;
        await this.ledger.trasladar(m, {
          variantId: unit.variantId,
          desdeWarehouseId: origenId,
          hastaWarehouseId: dto.toWarehouseId,
          cantidad,
          motivo: 'STOCK_UNIT_TRANSFER',
          motivos: {
            salida: 'STOCK_UNIT_TRANSFER',
            entrada: 'STOCK_UNIT_TRANSFER',
          },
          referenciaId: unit.id,
          notas: nota,
          usuarioId: userId,
          unidades: [unit.id],
          tenantId,
        });

        // El estante viejo es de la otra bodega: se limpia salvo que digan a
        // cuál llega. La bodega ya la movió el ledger.
        if (dto.toStandId !== undefined) {
          await unitRepo.update(
            { id: unit.id, tenantId },
            { standId: dto.toStandId ?? null },
          );
        }
      }

      // Se releen: el ledger movió la bodega con un UPDATE, así que los
      // objetos cargados arriba todavía dicen la de origen, y quien imprime
      // etiquetas con esta respuesta imprimiría la bodega equivocada.
      return unitRepo.find({
        where: { id: In(units.map((u) => u.id)), tenantId },
      });
    });
  }

  /**
   * La variante donde vive el inventario de una caja cerrada.
   *
   * Una caja trae varias tallas, pero el stock agregado necesita una: se usa
   * la primera activa del producto/color y al abrirla se reparte a las tallas
   * reales. Es la misma regla que sigue la recepción de una compra.
   */
  private async equivalentVariant(
    m: EntityManager,
    productId: string,
    colorId: string | null,
    tenantId: string,
  ): Promise<ProductVariant> {
    const variantRepo = m.getRepository(ProductVariant);
    const existente = await variantRepo.findOne({
      where: {
        productId,
        ...(colorId ? { colorId } : {}),
        tenantId,
        isActive: true,
      },
      order: { createdAt: 'ASC' },
    });
    if (existente) return existente;

    // Antes esto lanzaba un error y dejaba la caja imposible de recibir: pasaba
    // cuando el producto se creaba al vuelo dentro de la compra y el color de la
    // caja todavía no tenía variante (el dueño elige el color de la caja, no una
    // variante). En vez de bloquear, se crea la variante "sombrilla" —sin talla—
    // que es justamente donde el modelo guarda el agregado de una caja cerrada
    // hasta que se abre y se reparte a las tallas reales. Con esto el color de la
    // caja siempre tiene dónde vivir, y la referencia queda con esa variante de
    // color, como espera quien luego la ve en el producto.
    const product = await m
      .getRepository(Product)
      .findOne({ where: { id: productId, tenantId } });
    if (!product) throw new NotFoundException('Producto no encontrado');
    const color = colorId
      ? await m
          .getRepository(Color)
          .findOne({ where: { id: colorId, tenantId } })
      : null;

    const nueva = variantRepo.create({
      productId,
      sku: await this.uniqueVariantSku(
        variantRepo,
        product.skuPrefix,
        color?.name ?? null,
        tenantId,
      ),
      sizeId: null,
      colorId: colorId ?? null,
      barcode: await this.uniqueVariantBarcode(variantRepo, tenantId),
      priceOverride: null,
      isActive: true,
      tenantId,
    });
    return variantRepo.save(nueva);
  }

  /** Un código de variante ("modelo", prefijo 78) único dentro del tenant. */
  private async uniqueVariantBarcode(
    variantRepo: Repository<ProductVariant>,
    tenantId: string,
  ): Promise<string> {
    for (let intento = 0; intento < 20; intento++) {
      const candidate = `78${Date.now().toString().slice(-8)}${Math.floor(
        Math.random() * 10000,
      )
        .toString()
        .padStart(4, '0')}`;
      const choca = await variantRepo.findOne({
        where: { barcode: candidate, tenantId },
      });
      if (!choca) return candidate;
    }
    throw new BadRequestException(
      'No se pudo generar un código de variante único.',
    );
  }

  /** Un SKU legible (referencia + color) único dentro del tenant. */
  private async uniqueVariantSku(
    variantRepo: Repository<ProductVariant>,
    skuPrefix: string,
    colorName: string | null,
    tenantId: string,
  ): Promise<string> {
    const base = [skuPrefix, colorName]
      .filter(Boolean)
      .join('-')
      .toUpperCase()
      .replace(/\s+/g, '');
    for (let intento = 0; intento < 50; intento++) {
      const candidate = intento === 0 ? base : `${base}-${intento}`;
      const choca = await variantRepo.findOne({
        where: { sku: candidate, tenantId },
      });
      if (!choca) return candidate;
    }
    throw new BadRequestException(
      'No se pudo generar un SKU de variante único.',
    );
  }

  /** Variantes del producto por talla, para poder detallar lo que trae la caja. */
  private async variantsBySize(
    m: EntityManager,
    params: { productId: string; colorId: string | null; sizeIds: string[] },
    tenantId: string,
  ): Promise<Map<string, ProductVariant>> {
    if (params.sizeIds.length === 0) return new Map();
    const variants = await m.getRepository(ProductVariant).find({
      where: {
        productId: params.productId,
        tenantId,
        isActive: true,
        sizeId: In(params.sizeIds),
        ...(params.colorId ? { colorId: params.colorId } : {}),
      },
    });
    return new Map(
      variants
        .filter((variant) => variant.sizeId)
        .map((variant) => [variant.sizeId!, variant]),
    );
  }

  /**
   * Abre una caja: la marca como abierta y crea una unidad por cada par de su
   * curva, cada una con su propio código.
   *
   * La caja **no se borra**: queda en `SPLIT` para que el código ya impreso
   * siga siendo rastreable si aparece pegado en algún lado.
   */
  /**
   * Abrir una caja: entera, o sacando solo unos pares.
   *
   * `pedido` sin definir abre la caja completa, que es como funcionó siempre.
   * Con `pedido`, salen esos pares y **la caja se queda con el resto**: sigue
   * siendo una caja, con su código, su etiqueta y menos pares adentro. Es lo
   * que pasa de verdad cuando se sacan tres para la vitrina.
   *
   * `destinoId` manda los pares a **otra bodega**: la caja llega a la central,
   * se abre y los pares se van al local donde se van a vender. Antes eso eran
   * dos pasos —abrir acá y después trasladar—, y el traslado había que armarlo
   * a mano código por código.
   */
  async splitBox(
    unitId: string,
    userId: string,
    tenantId: string,
    pedido?: RenglonDeTalla[],
    destinoId?: string,
  ): Promise<{ parent: StockUnit; units: StockUnit[] }> {
    return retryOnUniqueViolation(async () =>
      this.dataSource.transaction(async (m) => {
        const unitRepo = m.getRepository(StockUnit);
        const box = await unitRepo.findOne({
          where: { id: unitId, tenantId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!box) throw new NotFoundException('Bulto no encontrado');
        if (box.kind !== StockUnitKind.BOX) {
          throw new BadRequestException('Solo se pueden abrir cajas.');
        }
        if (box.status !== StockUnitStatus.IN_STOCK) {
          throw new BadRequestException(
            'Solo se puede abrir una caja que esté en inventario.',
          );
        }
        if (!box.variantId) {
          throw new BadRequestException(
            'La caja no tiene una variante asociada. Vuelve a recibirla o ejecuta la migración de F5.',
          );
        }

        // Las cajas nuevas conservan un snapshot propio. Las recibidas antes de
        // esta capacidad mantienen compatibilidad leyendo la curva del renglón.
        const boxContents = await m.getRepository(StockUnitContent).find({
          where: { boxUnitId: box.id, tenantId },
        });
        const line = box.purchaseBoxLineId
          ? await m
              .getRepository(PurchaseBoxLine)
              .createQueryBuilder('line')
              .setLock('pessimistic_write')
              .where('line.id = :lineId', { lineId: box.purchaseBoxLineId })
              .andWhere('line.tenantId = :tenantId', { tenantId })
              .getOne()
          : null;
        const fallbackCurveItems =
          boxContents.length === 0 && line?.sizeCurveId
            ? await m.getRepository(SizeCurveItem).find({
                where: { curveId: line.sizeCurveId, tenantId },
              })
            : [];
        const distribution =
          boxContents.length > 0
            ? boxContents
                .filter((item) => item.actualQuantity > 0)
                .map((item) => ({
                  sizeId: item.sizeId,
                  quantity: item.actualQuantity,
                }))
            : fallbackCurveItems.map((item) => ({
                sizeId: item.sizeId,
                quantity: item.quantity,
              }));
        const dentroDeLaCaja = distribution.reduce(
          (sum, item) => sum + item.quantity,
          0,
        );
        if (distribution.length > 0 && dentroDeLaCaja !== box.quantity) {
          throw new BadRequestException(
            `La curva reparte ${dentroDeLaCaja} unidades pero la caja contiene ${box.quantity}. Corrige el renglón antes de abrirla.`,
          );
        }
        // Qué sale y qué queda. La aritmética vive aparte, con sus pruebas y
        // sin base de datos. Ver `apertura-parcial.ts`.
        let apertura;
        try {
          apertura = repartoDeLaApertura(distribution, pedido);
        } catch (error) {
          if (error instanceof AperturaImposible) {
            throw new BadRequestException(error.message);
          }
          throw error;
        }
        const queSale = apertura.sale;
        const curveQuantity = apertura.totalQueSale;

        const variantRepo = m.getRepository(ProductVariant);
        const boxVariant = await variantRepo.findOne({
          where: { id: box.variantId, tenantId },
        });
        const targetColorId = box.colorId ?? boxVariant?.colorId ?? null;
        const variants = await variantRepo.find({
          where: {
            productId: box.productId,
            tenantId,
            isActive: true,
            sizeId: In(queSale.map((item) => item.sizeId)),
            ...(targetColorId ? { colorId: targetColorId } : {}),
          },
          order: { createdAt: 'ASC' },
        });
        const variantBySize = new Map<string, ProductVariant>();
        for (const variant of variants) {
          if (variant.sizeId && !variantBySize.has(variant.sizeId)) {
            variantBySize.set(variant.sizeId, variant);
          }
        }
        const missingSize = queSale.find(
          (item) => !variantBySize.has(item.sizeId),
        );
        if (missingSize) {
          throw new BadRequestException(
            'Falta una variante activa para una de las tallas de la curva y el color de la caja. Créala antes de abrir la caja.',
          );
        }

        // A dónde va cada talla. La caja no se mueve: se abre donde está y lo
        // que sale nace en la bodega que se pidió.
        //
        // **No todo tiene que ir al mismo sitio.** De una caja de 24 salen 6
        // para el local y el resto se queda en la central; obligar a un único
        // destino era abrir la caja dos veces, una por cada bodega.
        const pedidas = [
          ...new Set(
            [
              destinoId,
              ...queSale.map((r) => r.warehouseId).filter(Boolean),
            ].filter((x): x is string => !!x),
          ),
        ];
        const bodegas = pedidas.length
          ? await m.getRepository(Warehouse).find({
              where: { id: In(pedidas), tenantId },
            })
          : [];
        const porId = new Map(bodegas.map((b) => [b.id, b]));
        for (const pedida of pedidas) {
          if (!porId.has(pedida)) {
            throw new NotFoundException('La bodega de destino no existe.');
          }
        }
        /** La bodega de esa talla: la suya, la general, o la de la caja. */
        const bodegaDe = (renglon: RenglonDeTalla) =>
          renglon.warehouseId ?? destinoId ?? box.warehouseId;
        const seMudaAlgo = queSale.some((r) => bodegaDe(r) !== box.warehouseId);

        const units: StockUnit[] = [];
        const base = box.barcode.slice(0, 16);

        // La secuencia de las unidades continúa DESPUÉS de la de todas las
        // cajas y unidades ya emitidas del renglón. Si empezara en 1, la
        // El número de par continúa después de los que ya salieron de esta
        // misma caja: en una apertura parcial la segunda tanda no puede volver
        // a llamarse 1, 2, 3 —dos pares distintos con el mismo puesto—.
        const yaSalieron = await unitRepo.count({
          where: { parentUnitId: box.id, tenantId },
        });
        let pairSequence = yaSalieron + 1;

        // **El código del par lleva el de su caja adentro.** Ver
        // `codigo-del-par.ts`: la caja entera, y detrás el número de par.
        const derivados = codigosDerivados({
          codigoDeLaCaja: box.barcode,
          desdeElPar: pairSequence,
          cuantos: curveQuantity,
        });
        // Lo que no se pudo derivar —una caja con código ajeno, o pares más
        // allá del 99— se numera como antes. No bloquea la apertura: una caja
        // que no se abre deja la mercancía sin vender.
        const porNumerar = curveQuantity - derivados.length;
        const hoy = new Date();
        let viejos: string[] = [];
        if (porNumerar > 0) {
          const ultimaDelRenglon =
            (await this.nextUnitSequence(base.slice(0, 13), tenantId, m)) - 1;
          const { enElRenglon, faltan } = paresDeLaCaja({
            codigoDeLaCaja: box.barcode,
            ultimaUnidadUsada: ultimaDelRenglon,
            cantidad: porNumerar,
          });
          let tramosDelDia: TramoDeEtiquetas[] = [];
          if (faltan > 0) {
            try {
              tramosDelDia = await this.ledger.reservarEtiquetas(
                m,
                hoy,
                tenantId,
                faltan,
              );
            } catch (error) {
              if (error instanceof ConsecutivoAgotadoError) {
                throw new ConflictException(
                  explicarConsecutivoAgotado('STOCK_UNIT_INTAKE'),
                );
              }
              throw error;
            }
          }
          viejos = codigosDeLaApertura({
            cuerpoDelRenglon: base.slice(0, 13),
            enElRenglon,
            tramosDelDia,
            fecha: hoy,
          }).map((cuerpo) => withCheckDigit(cuerpo));
        }
        const codigos = [...derivados, ...viejos];
        let indiceDelCodigo = 0;

        // **Los pares se numeran en orden de talla.** El 01 y el 02 son de la
        // 40, el 03 de la 41. Sin esto salían en el orden en que estuvieran
        // guardadas las tallas de la caja, y el código —que ahora se lee para
        // rastrear— no decía nada de lo que uno tiene en la mano. El orden es
        // el del catálogo, que ya es numérico de verdad.
        const enOrdenDeTalla = [...queSale].sort((a, b) => {
          const va = variantBySize.get(a.sizeId);
          const vb = variantBySize.get(b.sizeId);
          const oa = va?.sizeRef?.sortOrder ?? Number.MAX_SAFE_INTEGER;
          const ob = vb?.sizeRef?.sortOrder ?? Number.MAX_SAFE_INTEGER;
          if (oa !== ob) return oa - ob;
          return (va?.sizeRef?.name ?? '').localeCompare(
            vb?.sizeRef?.name ?? '',
          );
        });

        for (const item of enOrdenDeTalla) {
          const variant = variantBySize.get(item.sizeId)!;
          const bodegaDelRenglon = bodegaDe(item);
          const seMuda = bodegaDelRenglon !== box.warehouseId;
          for (let i = 0; i < item.quantity; i++) {
            // Ya viene con su verificador: los derivados lo traen y a los
            // numerados a la antigua se les puso arriba.
            const codigo = codigos[indiceDelCodigo];
            indiceDelCodigo++;
            units.push(
              unitRepo.create({
                barcode: codigo,
                kind: StockUnitKind.UNIT,
                status: StockUnitStatus.IN_STOCK,
                productId: box.productId,
                variantId: variant.id,
                colorId: targetColorId,
                sizeId: item.sizeId,
                warehouseId: bodegaDelRenglon,
                // El estante es de la bodega de la caja: en otra no existe.
                standId: seMuda ? null : box.standId,
                quantity: 1,
                cost: box.cost,
                purchaseBoxLineId: box.purchaseBoxLineId,
                parentUnitId: box.id,
                boxSequence: box.boxSequence,
                pairSequence,
                tenantId,
              }),
            );
            pairSequence++;
          }
        }

        // La caja cerrada vive en el agregado de una variante equivalente. Al
        // abrirla, redistribuye esas mismas unidades entre sus tallas reales.
        // Por variante **y bodega**: la misma talla puede terminar en dos
        // sitios distintos si se abre en dos tandas.
        const targetQuantities = new Map<string, number>();
        for (const item of queSale) {
          const variantId = variantBySize.get(item.sizeId)!.id;
          const clave = `${variantId}|${bodegaDe(item)}`;
          targetQuantities.set(
            clave,
            (targetQuantities.get(clave) ?? 0) + item.quantity,
          );
        }
        const stockRepo = m.getRepository(Stock);
        // Ojo: las claves de `targetQuantities` son «variante|bodega», no
        // identificadores. Pasarlas a un `IN` mandaba a la base un uuid mal
        // formado y la apertura moría con «formato inválido».
        const affectedVariantIds = [
          ...new Set<string>([
            box.variantId,
            ...queSale.map((r) => variantBySize.get(r.sizeId)!.id),
          ]),
        ];
        const stocks = await stockRepo.find({
          where: {
            variantId: In(affectedVariantIds),
            warehouseId: box.warehouseId,
            tenantId,
          },
          lock: { mode: 'pessimistic_write' },
        });
        const stockByVariant = new Map(
          stocks.map((stock) => [stock.variantId, stock]),
        );
        const sourceStock = stockByVariant.get(box.variantId);
        if (!sourceStock || Number(sourceStock.quantity) < curveQuantity) {
          throw new BadRequestException(
            'El stock agregado de la caja no alcanza para abrirla. Corrige el inventario antes de continuar.',
          );
        }
        // Qué sale de dónde y qué entra a dónde. Con destino distinto son dos
        // bodegas en la misma operación: lo que sale de la caja sale de la de
        // ella, y los pares entran a la otra. Por eso la clave lleva las dos
        // cosas y no solo la variante.
        const deltas = new Map<string, number>([
          [`${box.variantId}|${box.warehouseId}`, -curveQuantity],
        ]);
        for (const [clave, quantity] of targetQuantities) {
          deltas.set(clave, (deltas.get(clave) ?? 0) + quantity);
        }
        for (const [clave, delta] of deltas) {
          if (delta === 0) continue;
          const [variantId, warehouseId] = clave.split('|');
          // Los bultos los crea y marca este mismo bloque —la caja pasa a
          // SPLIT y nacen sus pares—, así que el ledger solo mueve el
          // agregado; si además creara códigos, el inventario se duplicaría.
          await this.ledger.mover(m, {
            variantId,
            warehouseId,
            cantidad: delta,
            motivo: 'STOCK_UNIT',
            referenciaId: box.id,
            notas:
              warehouseId === box.warehouseId
                ? `Apertura de la caja ${box.barcode}`
                : `Apertura de la caja ${box.barcode} hacia ${
                    porId.get(warehouseId)?.name ?? 'otra bodega'
                  }`,
            usuarioId: userId,
            bultosYaMovidos: true,
            tenantId,
          });
        }

        const saved = await unitRepo.save(units);

        // La caja que queda con pares adentro **sigue siendo una caja**: su
        // código y su etiqueta valen, y se le pueden sacar más después. Solo
        // cuando no queda nada deja de existir como caja.
        if (apertura.seVacia) {
          await unitRepo.update(
            { id: box.id, tenantId },
            { status: StockUnitStatus.SPLIT },
          );
        } else {
          await unitRepo.update(
            { id: box.id, tenantId },
            // ledger-exento: es el bulto, no la existencia; el agregado ya se
            // movió arriba.
            { quantity: box.quantity - curveQuantity },
          );
          const contentRepo = m.getRepository(StockUnitContent);
          const quedaPorTalla = new Map<string, number>(
            apertura.queda.map((r) => [r.sizeId, r.quantity] as const),
          );
          for (const contenido of boxContents) {
            const queda = quedaPorTalla.get(contenido.sizeId) ?? 0;
            if (contenido.actualQuantity !== queda) {
              contenido.actualQuantity = queda;
              await contentRepo.save(contenido);
            }
          }
        }
        const eventRepo = m.getRepository(StockUnitEvent);
        await eventRepo.save([
          eventRepo.create({
            stockUnitId: box.id,
            eventType: StockUnitEventType.SPLIT,
            fromStatus: StockUnitStatus.IN_STOCK,
            toStatus: apertura.seVacia
              ? StockUnitStatus.SPLIT
              : StockUnitStatus.IN_STOCK,
            referenceType: 'STOCK_UNIT',
            referenceId: box.id,
            userId,
            metadata: {
              children: saved.length,
              parcial: !apertura.seVacia,
              quedanEnLaCaja: apertura.totalQueQueda,
              ...(seMudaAlgo
                ? {
                    haciaLasBodegas: [
                      ...new Set<string>(queSale.map((r) => bodegaDe(r))),
                    ].map((id) => porId.get(id)?.name ?? id),
                  }
                : {}),
            },
            tenantId,
          }),
          ...saved.map((child) =>
            eventRepo.create({
              stockUnitId: child.id,
              eventType: StockUnitEventType.CREATED_FROM_BOX,
              fromStatus: null,
              toStatus: StockUnitStatus.IN_STOCK,
              referenceType: 'STOCK_UNIT',
              referenceId: box.id,
              userId,
              metadata: { parentBarcode: box.barcode, sizeId: child.sizeId },
              tenantId,
            }),
          ),
        ]);

        // El total agregado no cambia; solo deja de estar concentrado en la
        // variante equivalente de la caja y pasa a las tallas de la curva.
        return {
          parent: {
            ...box,
            status: apertura.seVacia
              ? StockUnitStatus.SPLIT
              : StockUnitStatus.IN_STOCK,
            quantity: apertura.seVacia
              ? box.quantity
              : box.quantity - curveQuantity,
          },
          units: saved,
        };
      }),
    );
  }

  /**
   * Siguiente número de bulto libre dentro del renglón.
   *
   * Cajas y unidades comparten el mismo espacio de secuencias (los tres
   * últimos dígitos del código), así que se continúa desde el mayor emitido.
   * Usar el conteo daría colisiones en cuanto se abre una caja.
   */
  /**
   * El siguiente número de bulto libre para un prefijo de código.
   *
   * **El universo es el prefijo, no el renglón.** Se miraban solo los bultos
   * del renglón que se estaba recibiendo, y eso no alcanza: el prefijo es
   * `AAMMDD | orden(4) | renglón(3)`, y el tramo «orden» sale de los últimos
   * cuatro dígitos del número de orden —un consecutivo que **reinicia cada
   * día**—. La «0001» de ayer y la «0001» de hoy comparten prefijo; recibidas
   * el mismo día, sus renglones número 1 pedían el mismo código y la recepción
   * moría con «Ya existe un registro con ese código de barras».
   *
   * Preguntando por el prefijo se ven todos los que ya lo usan —los del propio
   * renglón incluidos, que comparten prefijo cuando se recibe el mismo día—,
   * así que el número que sale está libre venga de donde venga.
   */
  private async nextUnitSequence(
    prefix: string,
    tenantId: string,
    manager?: EntityManager,
  ): Promise<number> {
    const repository = manager
      ? manager.getRepository(StockUnit)
      : this.unitRepo;
    const rows = await repository
      .createQueryBuilder('unit')
      .select('unit.barcode', 'barcode')
      .where('unit.tenantId = :tenantId', { tenantId })
      .andWhere('unit.barcode LIKE :prefix', { prefix: `${prefix}%` })
      .getRawMany<{ barcode: string }>();
    let max = 0;
    for (const r of rows) {
      if (!r.barcode.startsWith(prefix)) continue;
      const seq = Number(r.barcode.slice(13, 16));
      if (!Number.isNaN(seq) && seq > max) max = seq;
    }
    return max + 1;
  }

  async getBoxContents(boxId: string, tenantId: string) {
    const box = await this.unitRepo.findOne({
      where: { id: boxId, tenantId },
    });
    if (!box) throw new NotFoundException('Caja no encontrada');
    if (box.kind !== StockUnitKind.BOX) {
      throw new BadRequestException('El código no corresponde a una caja.');
    }

    const [contents, variants] = await Promise.all([
      this.contentRepo.find({
        where: { boxUnitId: box.id, tenantId },
      }),
      this.dataSource.getRepository(ProductVariant).find({
        where: {
          productId: box.productId,
          tenantId,
          isActive: true,
          ...(box.colorId ? { colorId: box.colorId } : {}),
        },
        order: { createdAt: 'ASC' },
      }),
    ]);

    const availableSizes = variants
      .filter((variant) => variant.sizeId && variant.sizeRef)
      .map((variant) => ({
        sizeId: variant.sizeId!,
        name: variant.sizeRef!.name,
        sortOrder: variant.sizeRef!.sortOrder,
      }))
      .filter(
        (item, index, rows) =>
          rows.findIndex((candidate) => candidate.sizeId === item.sizeId) ===
          index,
      )
      .sort(
        (a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name),
      );

    const orderBySize = new Map(
      availableSizes.map((size, index) => [size.sizeId, index]),
    );
    contents.sort(
      (a, b) =>
        (orderBySize.get(a.sizeId) ?? Number.MAX_SAFE_INTEGER) -
        (orderBySize.get(b.sizeId) ?? Number.MAX_SAFE_INTEGER),
    );

    // Y el catálogo entero de la tienda, no solo lo que el producto ya tiene.
    //
    // Las tallas de una caja **no se saben hasta que se abre**: llega rotulada
    // «x24» y adentro viene el surtido que el proveedor quiso mandar. Ofrecer
    // únicamente las tallas que ya existen como variante dejaba el trabajo en
    // un callejón —«créalas primero desde Productos»— justo en el momento en
    // que se están descubriendo. La talla que se elija de acá crea su variante
    // al guardar; del catálogo, no como texto libre.
    const catalogo = await this.dataSource.getRepository(Size).find({
      where: { tenantId },
      order: { sortOrder: 'ASC', name: 'ASC' },
    });

    return {
      box: {
        id: box.id,
        barcode: box.barcode,
        quantity: box.quantity,
        status: box.status,
      },
      items: contents,
      availableSizes,
      catalogoDeTallas: catalogo.map((talla) => ({
        sizeId: talla.id,
        name: talla.name,
        sortOrder: talla.sortOrder,
        /** Si el producto ya la tiene: las demás se crean al guardar. */
        yaEnElProducto: availableSizes.some((s) => s.sizeId === talla.id),
      })),
    };
  }

  /**
   * Crea las variantes que falten para las tallas que se están registrando.
   *
   * La talla viene del **catálogo de la tienda** (la pantalla la ofrece de
   * ahí), así que lo que se crea es la variante que faltaba, no una talla
   * inventada. El color lo hereda de la caja: es el mismo par.
   */
  private async asegurarLasTallas(
    boxId: string,
    items: { sizeId: string; quantity: number }[],
    tenantId: string,
  ): Promise<void> {
    const conCantidad = items.filter((item) => item.quantity > 0);
    if (conCantidad.length === 0) return;

    const box = await this.unitRepo.findOne({
      where: { id: boxId, tenantId },
    });
    if (!box?.productId) return;

    // El color de la caja o, si no lo tiene, el de la variante donde vive su
    // inventario. **La misma regla que usa abrir la caja**: si acá se usara
    // otro, las variantes creadas no serían las que después se buscan y la
    // apertura volvería a fallar por «falta una variante activa».
    const boxVariant = box.variantId
      ? await this.dataSource
          .getRepository(ProductVariant)
          .findOne({ where: { id: box.variantId, tenantId } })
      : null;
    const colorId = box.colorId ?? boxVariant?.colorId ?? null;

    const existentes = await this.dataSource
      .getRepository(ProductVariant)
      .find({
        where: {
          productId: box.productId,
          tenantId,
          isActive: true,
          sizeId: In(conCantidad.map((item) => item.sizeId)),
          ...(colorId ? { colorId } : {}),
        },
      });
    const yaEstan = new Set(existentes.map((v) => v.sizeId));
    const faltan = conCantidad.filter((item) => !yaEstan.has(item.sizeId));
    if (faltan.length === 0) return;

    const [tallas, color] = await Promise.all([
      this.dataSource.getRepository(Size).find({
        where: { id: In(faltan.map((item) => item.sizeId)), tenantId },
      }),
      colorId
        ? this.dataSource
            .getRepository(Color)
            .findOne({ where: { id: colorId, tenantId } })
        : Promise.resolve(null),
    ]);
    const nombrePorId = new Map(tallas.map((t) => [t.id, t.name]));

    for (const item of faltan) {
      const nombre = nombrePorId.get(item.sizeId);
      if (!nombre) {
        throw new BadRequestException(
          'Una de las tallas elegidas ya no existe en el catálogo.',
        );
      }
      await this.products.asegurarVariante(
        box.productId,
        { size: nombre, color: color?.name ?? null },
        tenantId,
      );
    }
  }

  /**
   * Cambiar cuántos pares trae una caja cerrada, **sin** contar tallas.
   *
   * «Dice 18 pero quiero editar el 18.» Una caja recién recibida no tiene
   * tallas detalladas, y contar dieciocho pares por talla para corregir un
   * total es demasiado pedir con la caja cerrada. El total es de la caja; el
   * ledger mueve el agregado con la diferencia, igual que al detallar.
   *
   * Si la caja ya tiene tallas detalladas, el total es la suma de ellas y se
   * cambia por las tallas: un total suelto las dejaría mintiendo.
   */
  async cambiarCantidadDeCaja(
    id: string,
    cantidad: number,
    userId: string,
    tenantId: string,
  ): Promise<{ id: string; barcode: string; quantity: number }> {
    if (!Number.isInteger(cantidad) || cantidad < 1) {
      throw new BadRequestException('La caja tiene que traer al menos un par.');
    }
    return this.dataSource.transaction(async (m) => {
      const unitRepo = m.getRepository(StockUnit);
      const box = await unitRepo.findOne({
        where: { id, tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!box) throw new NotFoundException('Código no encontrado');
      if (box.kind !== StockUnitKind.BOX) {
        throw new BadRequestException(
          'Un par es un par: no tiene cantidad que cambiar.',
        );
      }
      if (box.status !== StockUnitStatus.IN_STOCK) {
        throw new BadRequestException(
          `Esta caja ${DESCRIPCION_DE_ESTADO[box.status]}: solo se cambia lo que está en inventario.`,
        );
      }
      if (!box.variantId) {
        throw new BadRequestException(
          'Esta caja no tiene referencia asociada.',
        );
      }
      const detalladas = await m
        .getRepository(StockUnitContent)
        .createQueryBuilder('c')
        .select('COALESCE(SUM(c.actual_quantity), 0)', 'total')
        .where('c.box_unit_id = :id AND c.tenant_id = :tenantId', {
          id,
          tenantId,
        })
        .getRawOne<{ total: string }>();
      if (Number(detalladas?.total ?? 0) > 0) {
        throw new BadRequestException(
          'Esta caja ya tiene tallas detalladas: el total es la suma de ellas. Cambia las tallas.',
        );
      }
      const delta = cantidad - box.quantity;
      if (delta === 0) {
        throw new BadRequestException(`La caja ya dice ${cantidad}.`);
      }
      const stock = await m.getRepository(Stock).findOne({
        where: {
          variantId: box.variantId,
          warehouseId: box.warehouseId,
          tenantId,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!stock || Number(stock.quantity) + delta < 0) {
        throw new BadRequestException(
          'El stock agregado no alcanza para registrar esta diferencia.',
        );
      }
      await this.ledger.mover(m, {
        variantId: box.variantId,
        warehouseId: box.warehouseId,
        cantidad: delta,
        motivo: 'STOCK_UNIT',
        referenciaId: box.id,
        notas: `Cantidad de la caja ${box.barcode}: ${box.quantity} -> ${cantidad} (${delta > 0 ? '+' : ''}${delta})`,
        usuarioId: userId,
        bultosYaMovidos: true,
        tenantId,
      });
      const anterior = box.quantity;
      box.quantity = cantidad; // ledger-exento: es un bulto, no la existencia
      await unitRepo.save(box);
      await m.getRepository(StockUnitEvent).save(
        m.getRepository(StockUnitEvent).create({
          stockUnitId: box.id,
          eventType: StockUnitEventType.CONTENT_UPDATED,
          fromStatus: box.status,
          toStatus: box.status,
          referenceType: 'STOCK_UNIT',
          referenceId: box.id,
          userId,
          metadata: {
            previousQuantity: anterior,
            quantity: cantidad,
            sinTallas: true,
          },
          tenantId,
        }),
      );
      return { id: box.id, barcode: box.barcode, quantity: cantidad };
    });
  }

  /**
   * Registra lo que realmente llegó dentro de una caja. La lista recibida es
   * completa: una talla omitida queda en cero, sin borrar el esperado.
   */
  async updateBoxContents(
    boxId: string,
    items: { sizeId: string; quantity: number }[],
    userId: string,
    tenantId: string,
  ) {
    const sizeIds = items.map((item) => item.sizeId);
    if (new Set(sizeIds).size !== sizeIds.length) {
      throw new BadRequestException('Cada talla solo puede aparecer una vez.');
    }
    const newQuantity = items.reduce((sum, item) => sum + item.quantity, 0);
    if (newQuantity <= 0) {
      throw new BadRequestException(
        'Una caja debe contener al menos una unidad.',
      );
    }

    // Las tallas que el producto todavía no tiene se crean **antes** de la
    // transacción, y a propósito.
    //
    // Las tallas de una caja no se saben hasta abrirla: llega rotulada «x24» y
    // adentro viene lo que el proveedor mandó. Antes, decir «vinieron 6 de la
    // 38» exigía que la 38 ya existiera como variante del producto, y si no
    // existía el trabajo se acababa ahí —«créalas primero desde Productos»—
    // justo en el momento de descubrirlas.
    //
    // Fuera de la transacción porque las crea el único punto que sabe crear
    // variantes (SKU y código de barras libres, catálogo de talla y color). Si
    // la transacción de abajo fallara, la variante creada no sobra: esa talla
    // de ese producto **existe**, lo acaba de decir quien tiene la caja
    // enfrente.
    await this.asegurarLasTallas(boxId, items, tenantId);

    await this.dataSource.transaction(async (m) => {
      const unitRepo = m.getRepository(StockUnit);
      const box = await unitRepo.findOne({
        where: { id: boxId, tenantId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!box) throw new NotFoundException('Caja no encontrada');
      if (box.kind !== StockUnitKind.BOX) {
        throw new BadRequestException('Solo se puede detallar una caja.');
      }
      if (box.status !== StockUnitStatus.IN_STOCK) {
        throw new BadRequestException(
          'Solo se puede corregir una caja que esté en inventario.',
        );
      }
      if (!box.variantId) {
        throw new BadRequestException(
          'La caja no tiene variante de inventario.',
        );
      }

      const variants = await m.getRepository(ProductVariant).find({
        where: {
          productId: box.productId,
          tenantId,
          isActive: true,
          sizeId: In(sizeIds),
          ...(box.colorId ? { colorId: box.colorId } : {}),
        },
        order: { createdAt: 'ASC' },
      });
      const variantBySize = new Map<string, ProductVariant>();
      for (const variant of variants) {
        if (variant.sizeId && !variantBySize.has(variant.sizeId)) {
          variantBySize.set(variant.sizeId, variant);
        }
      }
      // Las que faltaban se acaban de crear arriba. Si alguna sigue sin
      // aparecer es que su creación falló, y decirlo así —en vez de «no tiene
      // variante activa»— es lo único que le sirve a quien está con la caja.
      const missing = items.find(
        (item) => item.quantity > 0 && !variantBySize.has(item.sizeId),
      );
      if (missing) {
        throw new BadRequestException(
          'No se pudo preparar una de las tallas para este producto. Vuelve a intentarlo.',
        );
      }

      const contentRepo = m.getRepository(StockUnitContent);
      const existing = await contentRepo.find({
        where: { boxUnitId: box.id, tenantId },
      });
      const requestedBySize = new Map(
        items.map((item) => [item.sizeId, item.quantity]),
      );
      const existingBySize = new Map(
        existing.map((content) => [content.sizeId, content]),
      );

      for (const content of existing) {
        content.actualQuantity = requestedBySize.get(content.sizeId) ?? 0;
        content.variantId =
          variantBySize.get(content.sizeId)?.id ?? content.variantId;
      }
      for (const item of items) {
        if (existingBySize.has(item.sizeId)) continue;
        const variante = variantBySize.get(item.sizeId);
        // **Una talla en cero que la caja no tenía no es una fila.** De esa
        // talla no vino nada, y de las que no vinieron tampoco se crea la
        // variante, así que no habría con qué llenarla.
        //
        // Antes esto asumía que la variante existía siempre, y era verdad
        // mientras la pantalla mandaba solo las tallas del producto. Desde que
        // manda **todas las del catálogo** —para poder teclear de corrido— las
        // que van en cero llegaban sin variante y el guardado moría con
        // «Cannot read properties of undefined». Se cayó en producción con la
        // caja ya contada.
        if (item.quantity <= 0 || !variante) continue;
        existing.push(
          contentRepo.create({
            boxUnitId: box.id,
            sizeId: item.sizeId,
            variantId: variante.id,
            expectedQuantity: 0,
            actualQuantity: item.quantity,
            tenantId,
          }),
        );
      }
      await contentRepo.save(existing);

      const stockRepo = m.getRepository(Stock);
      const stock = await stockRepo.findOne({
        where: {
          variantId: box.variantId,
          warehouseId: box.warehouseId,
          tenantId,
        },
        lock: { mode: 'pessimistic_write' },
      });
      if (!stock) {
        throw new BadRequestException(
          'No existe el stock agregado de esta caja; corrígelo antes de detallarla.',
        );
      }
      const delta = newQuantity - box.quantity;
      const adjustedStock = Number(stock.quantity) + delta;
      if (adjustedStock < 0) {
        throw new BadRequestException(
          'El stock agregado no alcanza para registrar esta diferencia.',
        );
      }
      if (delta !== 0) {
        // La caja es un solo bulto y su cantidad cambia abajo: el ledger mueve
        // el agregado para que las dos cuentas sigan dando lo mismo.
        await this.ledger.mover(m, {
          variantId: box.variantId,
          warehouseId: box.warehouseId,
          cantidad: delta,
          motivo: 'STOCK_UNIT',
          referenciaId: box.id,
          notas: `Detalle físico de caja ${box.barcode}: ${box.quantity} -> ${newQuantity} (${delta > 0 ? '+' : ''}${delta})`,
          usuarioId: userId,
          bultosYaMovidos: true,
          tenantId,
        });
      }
      box.quantity = newQuantity; // ledger-exento: es un bulto, no la existencia
      await unitRepo.save(box);
      await m.getRepository(StockUnitEvent).save(
        m.getRepository(StockUnitEvent).create({
          stockUnitId: box.id,
          eventType: StockUnitEventType.CONTENT_UPDATED,
          fromStatus: box.status,
          toStatus: box.status,
          referenceType: 'STOCK_UNIT',
          referenceId: box.id,
          userId,
          metadata: {
            previousQuantity: box.quantity - delta,
            quantity: newQuantity,
            items: items.map((item) => ({
              sizeId: item.sizeId,
              quantity: item.quantity,
            })),
          },
          tenantId,
        }),
      );
    });

    return this.getBoxContents(boxId, tenantId);
  }

  async findByBarcode(barcode: string, tenantId: string): Promise<StockUnit> {
    const unit = await this.unitRepo.findOne({
      where: { barcode, tenantId },
      relations: { product: true, color: true, size: true, stand: true },
    });
    if (!unit)
      throw new NotFoundException(
        'No existe ninguna caja ni par con ese código',
      );
    return unit;
  }

  /**
   * La familia de un código: las demás tallas del modelo con su existencia
   * por bodega, la caja de la que salió con sus hermanos, y las otras cajas.
   * Acepta el código de un bulto, el de una talla, un SKU o la referencia.
   * Ver `familia-del-codigo.ts`.
   */
  async familiaDelCodigo(codigo: string, tenantId: string): Promise<Familia> {
    const texto = codigo.trim();
    if (!texto) throw new NotFoundException('Código vacío');
    const variantRepo = this.dataSource.getRepository(ProductVariant);

    let productId: string | null = null;
    let unidadId: string | null = null;
    let variantId: string | null = null;

    const unidad = await this.unitRepo.findOne({
      where: { barcode: texto, tenantId },
    });
    if (unidad) {
      productId = unidad.productId;
      unidadId = unidad.id;
    } else {
      const variante = await variantRepo
        .createQueryBuilder('v')
        .innerJoin('v.product', 'p', 'p.tenant_id = :tenantId', { tenantId })
        .where('v.barcode = :texto OR LOWER(v.sku) = LOWER(:texto)', { texto })
        .getOne();
      if (variante) {
        productId = variante.productId;
        variantId = variante.id;
      } else {
        const producto = await this.dataSource
          .getRepository(Product)
          .createQueryBuilder('p')
          .where('p.tenant_id = :tenantId', { tenantId })
          .andWhere('LOWER(p.sku_prefix) = LOWER(:texto)', { texto })
          .getOne();
        if (!producto) {
          throw new NotFoundException('No hay ningún producto con ese código');
        }
        productId = producto.id;
      }
    }

    const producto = await this.dataSource
      .getRepository(Product)
      .findOne({ where: { id: productId, tenantId } });
    if (!producto) throw new NotFoundException('Producto no encontrado');

    const variantes = await variantRepo.find({
      where: { productId },
      relations: ['sizeRef', 'colorRef'],
    });
    const variantIds = variantes.map((v) => v.id);
    const [stocks, unidades, bodegas] = await Promise.all([
      variantIds.length
        ? this.dataSource
            .getRepository(Stock)
            .find({ where: { variantId: In(variantIds), tenantId } })
        : Promise.resolve([]),
      // Un modelo grande tiene cientos de pares vendidos: con un tope basta
      // para ver la familia, y el historial completo vive en Cajas. Pero lo
      // que está **en existencia** va primero: ordenado solo por antigüedad,
      // el tope se llenaba de vendidos y los pares del estante no salían.
      this.unitRepo
        .createQueryBuilder('u')
        .leftJoinAndSelect('u.size', 'size')
        .where('u.product_id = :productId', { productId })
        .andWhere('u.tenant_id = :tenantId', { tenantId })
        // `take` no admite ordenar por una expresión (TypeORM la toma por un
        // alias y revienta); la talla es de muchos a uno, así que `limit`
        // corta filas de unidades sin partir nada.
        .addSelect(
          `CASE WHEN u.status = 'IN_STOCK' THEN 0 ELSE 1 END`,
          'prioridad',
        )
        .orderBy('prioridad', 'ASC')
        .addOrderBy('u.created_at', 'ASC')
        .limit(1500)
        .getMany(),
      this.dataSource.getRepository(Warehouse).find({ where: { tenantId } }),
    ]);

    return armarFamilia({
      producto,
      variantes: variantes.map((v) => ({
        id: v.id,
        sizeName: v.sizeName,
        colorName: v.colorName,
        barcode: v.barcode,
        sku: v.sku,
        isActive: v.isActive,
        priceOverride: v.priceOverride,
      })),
      stocks,
      bodegas: bodegas.map((b) => ({
        id: b.id,
        name: b.name,
        esVitrina: !!b.isExhibition,
      })),
      unidades: unidades.map((u) => ({
        id: u.id,
        barcode: u.barcode,
        kind: u.kind,
        status: u.status,
        variantId: u.variantId,
        sizeName: u.size?.name ?? null,
        warehouseId: u.warehouseId,
        quantity: u.quantity,
        parentUnitId: u.parentUnitId,
      })),
      codigo: { unidadId, variantId },
    });
  }

  async traceByBarcode(barcode: string, tenantId: string) {
    const normalized = barcode.trim();
    const unit = await this.unitRepo.findOne({
      where: { barcode: normalized, tenantId },
      relations: {
        product: true,
        color: true,
        size: true,
        stand: true,
        warehouse: true,
        contents: true,
      },
    });
    if (!unit) {
      throw new NotFoundException(
        `No existe ningún código físico "${normalized}" en esta tienda.`,
      );
    }

    const parent = unit.parentUnitId
      ? await this.unitRepo.findOne({
          where: { id: unit.parentUnitId, tenantId },
          relations: { product: true },
        })
      : null;
    const children = await this.unitRepo.find({
      where: { parentUnitId: unit.id, tenantId },
      relations: { size: true },
      order: { barcode: 'ASC' },
    });
    const purchaseLine = unit.purchaseBoxLineId
      ? await this.dataSource.getRepository(PurchaseBoxLine).findOne({
          where: { id: unit.purchaseBoxLineId, tenantId },
          relations: { purchaseOrder: { supplier: true } },
        })
      : null;
    const saleItem = await this.saleItemRepo.findOne({
      where: { stockUnitId: unit.id, tenantId },
      relations: ['sale', 'sale.client', 'sale.user', 'sale.warehouse'],
    });
    const events = await this.eventRepo.find({
      where: { stockUnitId: unit.id, tenantId },
      relations: { user: true },
      order: { createdAt: 'ASC' },
    });

    return {
      unit,
      parent,
      children,
      purchase: purchaseLine
        ? {
            lineId: purchaseLine.id,
            consecutive: purchaseLine.consecutive,
            orderId: purchaseLine.purchaseOrderId,
            orderNumber: purchaseLine.purchaseOrder?.orderNumber,
            supplier: purchaseLine.purchaseOrder?.supplier?.name ?? null,
            unitCost: Number(purchaseLine.unitCost),
          }
        : null,
      sale: saleItem
        ? {
            itemId: saleItem.id,
            quantity: saleItem.quantity,
            unitPrice: Number(saleItem.unitPrice),
            lineTotal: Number(saleItem.lineTotal),
            id: saleItem.sale.id,
            saleNumber: saleItem.sale.saleNumber,
            invoiceNumber: saleItem.sale.invoiceNumber,
            status: saleItem.sale.status,
            client: saleItem.sale.client
              ? `${saleItem.sale.client.firstName} ${saleItem.sale.client.lastName}`.trim()
              : null,
            user: saleItem.sale.user
              ? `${saleItem.sale.user.firstName} ${saleItem.sale.user.lastName}`.trim()
              : null,
            warehouse: saleItem.sale.warehouse?.name ?? null,
            createdAt: saleItem.sale.createdAt,
          }
        : null,
      events: events.map((event) => ({
        id: event.id,
        eventType: event.eventType,
        fromStatus: event.fromStatus,
        toStatus: event.toStatus,
        referenceType: event.referenceType,
        referenceId: event.referenceId,
        metadata: event.metadata,
        createdAt: event.createdAt,
        user: event.user
          ? {
              id: event.user.id,
              firstName: event.user.firstName,
              lastName: event.user.lastName,
            }
          : null,
      })),
    };
  }

  /**
   * Busca códigos físicos: cajas cerradas, pares sueltos o los dos.
   *
   * El **resumen se calcula sin el filtro de tipo**, a propósito: el
   * conmutador «Cajas / Pares» tiene que poder decir cuántas hay de cada una
   * *antes* de que alguien lo toque. El resto de filtros sí lo respeta,
   * porque la pregunta real de la bodega es «cuántas cajas tengo **aquí**».
   */
  /**
   * Dar de baja **un bulto concreto** por su código.
   *
   * «Detallar individual, dar de baja: que el sistema saque del inventario ese
   * par, que ya no exista.» Antes solo se podía desactivar el producto entero o
   * ajustar el agregado (que elige por antigüedad); esto saca **ese** par o esa
   * caja —el golpeado, el perdido, el robado— y deja el rastro de quién y cuándo.
   * Va por el ledger, que es el único que mueve inventario.
   */
  async darDeBaja(
    id: string,
    motivo: string | undefined,
    userId: string,
    tenantId: string,
  ): Promise<{ id: string; barcode: string; status: StockUnitStatus }> {
    return this.dataSource.transaction(async (manager) => {
      const unit = await manager
        .getRepository(StockUnit)
        .findOne({ where: { id, tenantId } });
      if (!unit) throw new NotFoundException('Código no encontrado');
      if (unit.status !== StockUnitStatus.IN_STOCK) {
        throw new BadRequestException(
          `Este código ${DESCRIPCION_DE_ESTADO[unit.status]}: solo se da de baja lo que está en inventario.`,
        );
      }
      if (!unit.variantId) {
        throw new BadRequestException(
          'Este código no está asociado a una talla; no se puede dar de baja por aquí.',
        );
      }
      const nota = motivo?.trim() ? `Baja: ${motivo.trim()}` : 'Baja manual';

      // Este bulto lo maneja este servicio, no el ledger: se marca de baja y se
      // deja el rastro aquí, y al ledger se le mueve **solo el agregado**
      // (`bultosYaMovidos: true`). Así las dos cuentas siguen dando lo mismo sin
      // depender de si el producto tiene activado el seguimiento por unidad.
      //
      // Si hay más códigos que existencia, el código que se da de baja es el
      // que sobraba y la existencia no baja por él (ver `baja-de-codigo.ts`).
      // Antes restaba siempre, y en AMAWAD una etiqueta fantasma se llevó un
      // par real: la caja quedó con 24 y la existencia en 23.
      const stock = await manager.getRepository(Stock).findOne({
        where: {
          variantId: unit.variantId,
          warehouseId: unit.warehouseId,
          tenantId,
        },
        lock: { mode: 'pessimistic_write' },
      });
      const enCodigos = await manager
        .getRepository(StockUnit)
        .createQueryBuilder('u')
        .select('COALESCE(SUM(u.quantity), 0)', 'total')
        .where('u.tenantId = :tenantId', { tenantId })
        .andWhere('u.variantId = :variantId', { variantId: unit.variantId })
        .andWhere('u.warehouseId = :warehouseId', {
          warehouseId: unit.warehouseId,
        })
        .andWhere('u.status = :status', { status: StockUnitStatus.IN_STOCK })
        .getRawOne<{ total: string }>();
      const baja = cuantoBajaLaExistencia({
        delCodigo: unit.quantity,
        existencia: Number(stock?.quantity ?? 0),
        enCodigos: Number(enCodigos?.total ?? 0),
      });
      if (baja > 0) {
        await this.ledger.mover(manager, {
          variantId: unit.variantId,
          warehouseId: unit.warehouseId,
          cantidad: -baja,
          motivo: 'ADJUSTMENT',
          notas:
            baja === unit.quantity
              ? nota
              : `${nota} · ${unit.quantity - baja} sin par detrás: la existencia ya no la contaba`,
          usuarioId: userId,
          bultosYaMovidos: true,
          tenantId,
        });
      }

      const unitRepo = manager.getRepository(StockUnit);
      unit.status = StockUnitStatus.WRITTEN_OFF;
      await unitRepo.save(unit);
      await manager.getRepository(StockUnitEvent).save(
        manager.getRepository(StockUnitEvent).create({
          stockUnitId: unit.id,
          eventType: StockUnitEventType.WRITTEN_OFF,
          fromStatus: StockUnitStatus.IN_STOCK,
          toStatus: StockUnitStatus.WRITTEN_OFF,
          referenceType: 'MANUAL_WRITE_OFF',
          referenceId: null,
          userId,
          metadata: {
            barcode: unit.barcode,
            motivo: motivo?.trim() || null,
            existenciaQueBajo: baja,
          },
          tenantId,
        }),
      );

      return {
        id,
        barcode: unit.barcode,
        status: StockUnitStatus.WRITTEN_OFF,
      };
    });
  }

  /**
   * Cambiar el costo con **alcance**, como en «detallar individual».
   *
   * El mismo modelo puede haber entrado con costos distintos, y a veces se
   * ingresa en cero para corregir después. Por eso el cambio no es siempre a
   * todo: el dueño elige si toca solo este bulto, lo ya vendido, todo lo que
   * está en inventario, o solo lo que quedó en cero. El costo no es inventario
   * (no mueve cantidades), así que no pasa por el ledger.
   */
  async recostear(
    id: string,
    nuevoCosto: number,
    alcance: AlcanceRecosteo,
    tenantId: string,
  ): Promise<{ alcance: AlcanceRecosteo; afectados: number }> {
    if (!(nuevoCosto >= 0)) {
      throw new BadRequestException('El costo no puede ser negativo.');
    }
    return this.dataSource.transaction(async (manager) => {
      const unit = await manager
        .getRepository(StockUnit)
        .findOne({ where: { id, tenantId } });
      if (!unit) throw new NotFoundException('Código no encontrado');
      const productId = unit.productId;
      if (!productId) {
        throw new BadRequestException(
          'Este código no está asociado a un producto.',
        );
      }

      // `query()` con RETURNING devuelve `[filas, count]` en pg; contamos las
      // filas devueltas para no depender de la forma exacta del resultado.
      const cuenta = (r: unknown): number => {
        if (Array.isArray(r) && Array.isArray(r[0])) return r[0].length;
        if (Array.isArray(r)) return r.length;
        return 0;
      };

      let afectados = 0;
      if (alcance === AlcanceRecosteo.UNIDAD) {
        const r = await manager.query(
          `UPDATE stock_units SET cost = $1 WHERE id = $2 AND tenant_id = $3 RETURNING id`,
          [nuevoCosto, id, tenantId],
        );
        afectados = cuenta(r);
      } else if (alcance === AlcanceRecosteo.EXISTENCIAS) {
        const r = await manager.query(
          `UPDATE stock_units SET cost = $1
            WHERE product_id = $2 AND tenant_id = $3 AND status = 'IN_STOCK'
          RETURNING id`,
          [nuevoCosto, productId, tenantId],
        );
        afectados = cuenta(r);
      } else if (alcance === AlcanceRecosteo.COSTO_CERO) {
        const r = await manager.query(
          `UPDATE stock_units SET cost = $1
            WHERE product_id = $2 AND tenant_id = $3 AND status = 'IN_STOCK'
              AND (cost IS NULL OR cost = 0)
          RETURNING id`,
          [nuevoCosto, productId, tenantId],
        );
        afectados = cuenta(r);
      } else {
        // vendidos: el costo histórico de las líneas de venta de este producto.
        const r = await manager.query(
          `UPDATE sale_items si SET unit_cost = $1
             FROM product_variants v
            WHERE si.variant_id = v.id
              AND v.product_id = $2
              AND si.tenant_id = $3
          RETURNING si.id`,
          [nuevoCosto, productId, tenantId],
        );
        afectados = cuenta(r);
      }

      return { alcance, afectados };
    });
  }

  /**
   * A cuánto va a llegar el cambio de costo, **antes** de hacerlo.
   *
   * «Vendidos» reescribe el costo histórico de todas las ventas del producto,
   * sin límite de fecha: corregir la caja que llegó hoy puede reescribir el
   * margen de todo el año. Eso lo pidió el dueño y así se queda, pero hay que
   * poder verlo antes de apretar el botón.
   */
  async alcanceDelRecosteo(
    id: string,
    alcance: AlcanceRecosteo,
    tenantId: string,
  ): Promise<{
    alcance: AlcanceRecosteo;
    afectados: number;
    /** Solo en «vendidos»: la venta más vieja que se reescribiría. */
    desde: string | null;
    hasta: string | null;
  }> {
    const unit = await this.unitRepo.findOne({ where: { id, tenantId } });
    if (!unit) throw new NotFoundException('Código no encontrado');
    const productId = unit.productId;
    if (!productId) {
      throw new BadRequestException(
        'Este código no está asociado a un producto.',
      );
    }

    if (alcance === AlcanceRecosteo.UNIDAD) {
      return { alcance, afectados: 1, desde: null, hasta: null };
    }

    if (alcance === AlcanceRecosteo.VENDIDOS) {
      const [fila] = await this.unitRepo.query(
        `SELECT COUNT(*)::int AS afectados,
                MIN(s.created_at) AS desde,
                MAX(s.created_at) AS hasta
           FROM sale_items si
           JOIN product_variants v ON si.variant_id = v.id
           JOIN sales s ON s.id = si.sale_id
          WHERE v.product_id = $1 AND si.tenant_id = $2`,
        [productId, tenantId],
      );
      return {
        alcance,
        afectados: fila?.afectados ?? 0,
        desde: fila?.desde ?? null,
        hasta: fila?.hasta ?? null,
      };
    }

    const soloEnCero = alcance === AlcanceRecosteo.COSTO_CERO;
    const [fila] = await this.unitRepo.query(
      `SELECT COUNT(*)::int AS afectados
         FROM stock_units
        WHERE product_id = $1 AND tenant_id = $2 AND status = 'IN_STOCK'
          ${soloEnCero ? 'AND (cost IS NULL OR cost = 0)' : ''}`,
      [productId, tenantId],
    );
    return {
      alcance,
      afectados: fila?.afectados ?? 0,
      desde: null,
      hasta: null,
    };
  }

  /**
   * Reasignar un bulto a **otra variante que ya existe**.
   *
   * «Le puedes cambiar el nombre, pero por algo que ya exista.» Es la corrección
   * de cuando un par se etiquetó como la referencia equivocada: conserva su
   * código impreso, pero pasa a contar como la otra talla/color. El agregado se
   * mueve de una a otra por el ledger; el código no se reinventa.
   */
  /**
   * «Este par es 42, no 41»: la misma referencia, otra talla o color.
   *
   * La variante de esa talla y color se crea si no existe —y la talla o el
   * color también, si no están en el catálogo—, con el mismo camino que usa
   * abrir una caja (`asegurarVariante`). Después es un reasignar normal.
   * Lo que no se manda se conserva: cambiar solo la talla deja el color.
   */
  async cambiarTallaOColor(
    id: string,
    cambio: { size: string | null; color: string | null },
    userId: string,
    tenantId: string,
  ): Promise<{ id: string; barcode: string; variantId: string }> {
    const unit = await this.unitRepo.findOne({
      where: { id, tenantId },
      relations: { size: true, color: true },
    });
    if (!unit) throw new NotFoundException('Código no encontrado');
    const size = (cambio.size ?? unit.size?.name ?? '').trim() || null;
    const color = (cambio.color ?? unit.color?.name ?? '').trim() || null;
    if (!size && !color) {
      throw new BadRequestException('Di la talla o el color al que pasa.');
    }
    const variante = await this.products.asegurarVariante(
      unit.productId,
      { size, color },
      tenantId,
    );
    if (variante.id === unit.variantId) {
      throw new BadRequestException('El bulto ya está en esa talla y color.');
    }
    return this.reasignar(id, variante.id, userId, tenantId);
  }

  async reasignar(
    id: string,
    nuevaVariantId: string,
    userId: string,
    tenantId: string,
  ): Promise<{ id: string; barcode: string; variantId: string }> {
    return this.dataSource.transaction(async (manager) => {
      const unitRepo = manager.getRepository(StockUnit);
      const unit = await unitRepo.findOne({ where: { id, tenantId } });
      if (!unit) throw new NotFoundException('Código no encontrado');
      if (unit.status !== StockUnitStatus.IN_STOCK) {
        throw new BadRequestException(
          `Este código ${DESCRIPCION_DE_ESTADO[unit.status]}: solo se reasigna lo que está en inventario.`,
        );
      }
      if (unit.variantId === nuevaVariantId) {
        throw new BadRequestException('El bulto ya está en esa referencia.');
      }
      const nueva = await manager
        .getRepository(ProductVariant)
        .findOne({ where: { id: nuevaVariantId, tenantId } });
      if (!nueva) {
        throw new NotFoundException('La referencia destino no existe.');
      }
      const variantAnterior = unit.variantId;

      // Sale del agregado de la variante vieja y entra al de la nueva; el bulto
      // ya lo movemos aquí, así que al ledger solo le toca el agregado.
      if (variantAnterior) {
        await this.ledger.mover(manager, {
          variantId: variantAnterior,
          warehouseId: unit.warehouseId,
          cantidad: -unit.quantity,
          motivo: 'STOCK_UNIT',
          notas: `Reasignado ${unit.barcode} a otra referencia`,
          usuarioId: userId,
          bultosYaMovidos: true,
          tenantId,
        });
      }

      unit.variantId = nuevaVariantId;
      unit.productId = nueva.productId;
      unit.sizeId = nueva.sizeId;
      unit.colorId = nueva.colorId;
      await unitRepo.save(unit);

      await this.ledger.mover(manager, {
        variantId: nuevaVariantId,
        warehouseId: unit.warehouseId,
        cantidad: unit.quantity,
        motivo: 'STOCK_UNIT',
        notas: `Reasignado ${unit.barcode} desde otra referencia`,
        usuarioId: userId,
        bultosYaMovidos: true,
        tenantId,
      });

      await manager.getRepository(StockUnitEvent).save(
        manager.getRepository(StockUnitEvent).create({
          stockUnitId: unit.id,
          eventType: StockUnitEventType.CONTENT_UPDATED,
          fromStatus: StockUnitStatus.IN_STOCK,
          toStatus: StockUnitStatus.IN_STOCK,
          referenceType: 'REASSIGNMENT',
          referenceId: null,
          userId,
          metadata: {
            tipo: 'REASIGNACION',
            barcode: unit.barcode,
            deVariante: variantAnterior,
            aVariante: nuevaVariantId,
          },
          tenantId,
        }),
      );

      return { id, barcode: unit.barcode, variantId: nuevaVariantId };
    });
  }

  async search(params: {
    q?: string;
    kind?: string;
    productId?: string;
    /** Una talla+color concreta: los bultos que respaldan esa existencia. */
    variantId?: string;
    status?: string;
    warehouseId?: string;
    /** Los pares que salieron de una caja concreta. */
    parentId?: string;
    /** Los códigos que se llevó una factura, para reimprimir sus etiquetas. */
    saleId?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
    tenantId: string;
  }) {
    const page = Math.max(1, Number(params.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(params.limit) || 25));
    this.validateSearchFilters(params);
    const kind = params.kind?.trim().toUpperCase();

    const qb = this.buildSearchQuery(params)
      .leftJoinAndSelect('unit.color', 'color')
      .leftJoinAndSelect('unit.size', 'size')
      .leftJoinAndSelect('unit.warehouse', 'warehouse')
      .leftJoinAndSelect('unit.stand', 'stand');
    if (kind) qb.andWhere('unit.kind = :kind', { kind });

    const [units, total] = await qb
      .orderBy('unit.createdAt', 'DESC')
      .addOrderBy('unit.barcode', 'ASC')
      .skip((page - 1) * limit)
      .take(limit)
      .getManyAndCount();

    const resumen = await this.summarizeSearch(params);

    const lineIds = [
      ...new Set(units.map((unit) => unit.purchaseBoxLineId).filter(Boolean)),
    ] as string[];
    const unitIds = units.map((unit) => unit.id);
    const lines: PurchaseBoxLine[] = lineIds.length
      ? await this.dataSource.getRepository(PurchaseBoxLine).find({
          where: { id: In(lineIds), tenantId: params.tenantId },
          relations: { purchaseOrder: true },
        })
      : [];
    const saleItems: SaleItem[] = unitIds.length
      ? await this.saleItemRepo.find({
          where: { stockUnitId: In(unitIds), tenantId: params.tenantId },
          relations: { sale: true },
          order: { createdAt: 'DESC' },
        })
      : [];
    // Cuántos pares nacieron de cada caja abierta: es lo que la bodega
    // pregunta al ver una caja en «Abierta» y no encontrarla en el estante.
    const openBoxIds = units
      .filter((unit) => unit.status === StockUnitStatus.SPLIT)
      .map((unit) => unit.id);
    const childCounts = openBoxIds.length
      ? await this.unitRepo
          .createQueryBuilder('child')
          .select('child.parentUnitId', 'parentId')
          .addSelect('COUNT(child.id)', 'total')
          .where('child.tenantId = :tenantId', { tenantId: params.tenantId })
          .andWhere('child.parentUnitId IN (:...openBoxIds)', { openBoxIds })
          .groupBy('child.parentUnitId')
          .getRawMany<{ parentId: string; total: string }>()
      : [];
    const childrenByBox = new Map(
      childCounts.map((row) => [row.parentId, Number(row.total)]),
    );
    // Qué trae cada caja. Sin esto, elegir una caja en el punto de venta —o
    // mirarla en el listado— obliga a abrir su detalle una por una para saber
    // qué tallas hay adentro.
    const boxIds = units
      .filter((unit) => unit.kind === StockUnitKind.BOX)
      .map((unit) => unit.id);
    const contentRows = boxIds.length
      ? await this.contentRepo.find({
          where: { boxUnitId: In(boxIds), tenantId: params.tenantId },
          relations: { size: true },
        })
      : [];
    const contentsByBox = new Map<
      string,
      { size: string; quantity: number }[]
    >();
    for (const row of contentRows) {
      if (Number(row.actualQuantity) <= 0) continue;
      const actual = contentsByBox.get(row.boxUnitId) ?? [];
      actual.push({
        size: row.size?.name ?? '',
        quantity: Number(row.actualQuantity),
      });
      contentsByBox.set(row.boxUnitId, actual);
    }
    // La caja de la que salió cada par. Sin el código a la vista, un par
    // abierto no se puede relacionar con su caja sin entrar a su detalle uno
    // por uno.
    const parentIds = [
      ...new Set(units.map((unit) => unit.parentUnitId).filter(Boolean)),
    ] as string[];
    const parents = parentIds.length
      ? await this.unitRepo.find({
          where: { id: In(parentIds), tenantId: params.tenantId },
          select: { id: true, barcode: true },
        })
      : [];
    const parentById = new Map(parents.map((parent) => [parent.id, parent]));
    const lineById = new Map(lines.map((line) => [line.id, line]));
    const saleByUnit = new Map<string, SaleItem>();
    for (const item of saleItems) {
      if (item.stockUnitId && !saleByUnit.has(item.stockUnitId)) {
        saleByUnit.set(item.stockUnitId, item);
      }
    }

    return {
      data: units.map((unit) => {
        const line = unit.purchaseBoxLineId
          ? lineById.get(unit.purchaseBoxLineId)
          : null;
        const saleItem = saleByUnit.get(unit.id);
        return {
          id: unit.id,
          barcode: unit.barcode,
          kind: unit.kind,
          status: unit.status,
          quantity: unit.quantity,
          cost: Number(unit.cost),
          createdAt: unit.createdAt,
          boxSequence: unit.boxSequence,
          pairSequence: unit.pairSequence,
          parentUnitId: unit.parentUnitId,
          parentBarcode: unit.parentUnitId
            ? (parentById.get(unit.parentUnitId)?.barcode ?? null)
            : null,
          childCount: childrenByBox.get(unit.id) ?? 0,
          contents: sortSizes(contentsByBox.get(unit.id) ?? []),
          product: {
            id: unit.product.id,
            name: unit.product.name,
            skuPrefix: unit.product.skuPrefix,
            imageUrl: unit.product.imageUrl ?? null,
            // El lote manda sobre el nombre del pedido al rotular la caja.
            lote: unit.product.lote ?? null,
          },
          color: unit.color
            ? { id: unit.color.id, name: unit.color.name }
            : null,
          size: unit.size ? { id: unit.size.id, name: unit.size.name } : null,
          warehouse: { id: unit.warehouse.id, name: unit.warehouse.name },
          stand: unit.stand
            ? { id: unit.stand.id, name: unit.stand.name }
            : null,
          boxLineId: unit.purchaseBoxLineId ?? null,
          // Para volver a la compra desde la caja: quien la detalla y abre
          // llega desde el renglón de la compra y quiere seguir con la siguiente.
          purchaseOrderId: line?.purchaseOrder?.id ?? null,
          orderNumber: line?.purchaseOrder?.orderNumber ?? null,
          // Con qué se rotula la caja al imprimir su etiqueta.
          pedidoNombre:
            line?.purchaseOrder?.orderName ||
            line?.purchaseOrder?.orderNumber ||
            null,
          saleNumber: saleItem?.sale?.saleNumber ?? null,
          invoiceNumber: saleItem?.sale?.invoiceNumber ?? null,
        };
      }),
      resumen,
      meta: { page, limit, total, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Cuántas cajas y cuántos pares hay bajo el filtro, y cuánto valen. */
  private async summarizeSearch(params: {
    q?: string;
    productId?: string;
    variantId?: string;
    status?: string;
    warehouseId?: string;
    parentId?: string;
    from?: string;
    to?: string;
    tenantId: string;
  }) {
    const filas = await this.buildSearchQuery(params)
      .select('unit.kind', 'kind')
      .addSelect('COUNT(unit.id)', 'bultos')
      .addSelect('COALESCE(SUM(unit.quantity), 0)', 'unidades')
      .addSelect('COALESCE(SUM(unit.quantity * unit.cost), 0)', 'costo')
      .groupBy('unit.kind')
      .getRawMany<{
        kind: string;
        bultos: string;
        unidades: string;
        costo: string;
      }>();
    const porTipo = (kind: StockUnitKind) =>
      filas.find((fila) => fila.kind === kind);
    const cajas = porTipo(StockUnitKind.BOX);
    const pares = porTipo(StockUnitKind.UNIT);
    return {
      cajas: Number(cajas?.bultos ?? 0),
      pares: Number(pares?.bultos ?? 0),
      // Unidades reales: una caja arrastra su contenido, un par vale uno.
      unidades: filas.reduce((suma, fila) => suma + Number(fila.unidades), 0),
      costo: filas.reduce((suma, fila) => suma + Number(fila.costo), 0),
    };
  }

  private validateSearchFilters(params: {
    from?: string;
    to?: string;
    kind?: string;
    status?: string;
    warehouseId?: string;
    productId?: string;
    variantId?: string;
    parentId?: string;
    saleId?: string;
  }) {
    for (const [label, value] of [
      ['desde', params.from],
      ['hasta', params.to],
    ] as const) {
      if (
        value &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(value) ||
          Number.isNaN(new Date(`${value}T00:00:00.000Z`).getTime()))
      ) {
        throw new BadRequestException(`La fecha ${label} no es válida.`);
      }
    }
    if (params.from && params.to && params.from > params.to) {
      throw new BadRequestException(
        'La fecha desde no puede ser posterior a la fecha hasta.',
      );
    }
    const kind = params.kind?.trim().toUpperCase();
    if (kind && !Object.values(StockUnitKind).includes(kind as StockUnitKind)) {
      throw new BadRequestException('Tipo inválido: solo cajas o pares.');
    }
    if (
      params.status &&
      !Object.values(StockUnitStatus).includes(params.status as StockUnitStatus)
    ) {
      throw new BadRequestException('Estado de código físico inválido.');
    }
    for (const [label, value] of [
      ['Bodega', params.warehouseId],
      ['Producto', params.productId],
      ['Talla', params.variantId],
      ['Caja', params.parentId],
      ['Venta', params.saleId],
    ] as const) {
      if (value && !UUID_PATTERN.test(value)) {
        throw new BadRequestException(`${label} inválida.`);
      }
    }
  }

  /**
   * Filtros comunes del buscador, **sin el tipo de bulto**.
   *
   * La búsqueda por texto va con `EXISTS` y no con `JOIN`: unir contra las
   * ventas duplica la fila del bulto que se vendió y editó más de una vez, y
   * con eso el conteo y las sumas del resumen salían infladas.
   */
  private buildSearchQuery(params: {
    q?: string;
    productId?: string;
    variantId?: string;
    status?: string;
    warehouseId?: string;
    parentId?: string;
    saleId?: string;
    from?: string;
    to?: string;
    tenantId: string;
  }): SelectQueryBuilder<StockUnit> {
    const qb = this.unitRepo
      .createQueryBuilder('unit')
      .leftJoinAndSelect('unit.product', 'product')
      .where('unit.tenantId = :tenantId', { tenantId: params.tenantId });

    const q = params.q?.trim();
    if (q) {
      qb.andWhere(
        new Brackets((where) => {
          where
            .where('unit.barcode ILIKE :q')
            .orWhere('product.name ILIKE :q')
            .orWhere('product.skuPrefix ILIKE :q')
            .orWhere(
              `EXISTS (SELECT 1 FROM purchase_box_lines pbl
                 JOIN purchase_orders po ON po.id = pbl.purchase_order_id
                WHERE pbl.id = unit.purchase_box_line_id
                  AND po.tenant_id = unit.tenant_id
                  AND po.order_number ILIKE :q)`,
            )
            .orWhere(
              `EXISTS (SELECT 1 FROM sale_items si
                 JOIN sales s ON s.id = si.sale_id
                WHERE si.stock_unit_id = unit.id
                  AND s.tenant_id = unit.tenant_id
                  AND (s.sale_number ILIKE :q OR s.invoice_number ILIKE :q))`,
            );
        }),
        { q: `%${q}%` },
      );
    }
    if (params.status) {
      qb.andWhere('unit.status = :status', { status: params.status });
    }
    if (params.warehouseId) {
      qb.andWhere('unit.warehouseId = :warehouseId', {
        warehouseId: params.warehouseId,
      });
    }
    if (params.productId) {
      qb.andWhere('unit.productId = :productId', {
        productId: params.productId,
      });
    }
    // Una talla+color concreta: los bultos que respaldan esa fila de existencia.
    if (params.variantId) {
      qb.andWhere('unit.variantId = :variantId', {
        variantId: params.variantId,
      });
    }
    // «Los códigos que se llevó esta factura». Se usa para reimprimir las
    // etiquetas desde la venta: llega el cliente con la caja sin etiqueta —o
    // rota— y hay que sacarla otra vez, sin ir a buscar código por código.
    //
    // Por `sale_items` y no por el estado del bulto: la venta puede estar
    // anulada y el par de vuelta en la bodega, y sigue siendo el que salió en
    // esa factura.
    if (params.saleId) {
      // Dos caminos porque hay dos formas de que un código salga en una venta:
      // escaneado —queda en el renglón— o sacado por el ledger cuando se vendió
      // sin pasar el lector, que lo anota en el movimiento. Buscar solo por el
      // renglón dejaba sin etiquetas justo a la venta que se hizo de afán.
      qb.andWhere(
        `(EXISTS (SELECT 1 FROM sale_items si
            WHERE si.stock_unit_id = unit.id
              AND si.sale_id = :saleId
              AND si.tenant_id = unit.tenant_id)
          OR unit.barcode IN (
            SELECT unnest(sm.unit_barcodes) FROM stock_movements sm
             WHERE sm.reference_id = :saleIdTexto
               AND sm.tenant_id = :tenantId
               AND sm.unit_barcodes IS NOT NULL))`,
        // El segundo va como lista y no como `EXISTS` correlacionado: pedir
        // «¿está este código en el arreglo de algún movimiento?» por cada
        // bulto recorría la tabla entera una vez por fila —3,3 s medidos—.
        // Así los códigos de la venta se resuelven **una sola vez**.
        //
        // Y dos nombres para el mismo valor a propósito: `sale_items.sale_id`
        // es `uuid` y `stock_movements.reference_id` es texto. Con un solo
        // parámetro, Postgres le pone el tipo del primer uso y el segundo
        // revienta con «operator does not exist: character varying = uuid».
        { saleId: params.saleId, saleIdTexto: params.saleId },
      );
    }
    // «Los pares de esta caja». Era la pregunta que quedaba sin respuesta al
    // abrirla: la caja decía «se abrió en 12 pares» y no había forma de verlos.
    if (params.parentId) {
      qb.andWhere('unit.parentUnitId = :parentId', {
        parentId: params.parentId,
      });
    }
    if (params.from) {
      qb.andWhere('unit.createdAt >= :from', {
        from: new Date(`${params.from}T00:00:00.000Z`),
      });
    }
    if (params.to) {
      const exclusiveTo = new Date(`${params.to}T00:00:00.000Z`);
      exclusiveTo.setUTCDate(exclusiveTo.getUTCDate() + 1);
      qb.andWhere('unit.createdAt < :to', { to: exclusiveTo });
    }
    return qb;
  }

  async findByBoxLine(
    boxLineId: string,
    tenantId: string,
  ): Promise<StockUnit[]> {
    return this.unitRepo.find({
      where: { purchaseBoxLineId: boxLineId, tenantId },
      relations: { size: true, contents: true },
      order: { barcode: 'ASC' },
    });
  }

  async markPrinted(
    ids: string[],
    userId: string,
    tenantId: string,
  ): Promise<{ count: number }> {
    if (ids.length === 0) return { count: 0 };
    return this.dataSource.transaction(async (manager) => {
      const units = await manager.getRepository(StockUnit).find({
        where: { id: In(ids), tenantId },
      });
      const printedAt = new Date();
      await manager
        .getRepository(StockUnit)
        .createQueryBuilder()
        .update(StockUnit)
        .set({ printedAt })
        .whereInIds(units.map((unit) => unit.id))
        .andWhere('tenant_id = :tenantId', { tenantId })
        .execute();
      if (units.length > 0) {
        const eventRepo = manager.getRepository(StockUnitEvent);
        await eventRepo.save(
          units.map((unit) =>
            eventRepo.create({
              stockUnitId: unit.id,
              eventType: StockUnitEventType.PRINTED,
              fromStatus: unit.status,
              toStatus: unit.status,
              referenceType: 'STOCK_UNIT',
              referenceId: unit.id,
              userId,
              metadata: {},
              tenantId,
            }),
          ),
        );
      }
      return { count: units.length };
    });
  }

  /**
   * Mantiene sincronizado el agregado `Stock` y deja el movimiento registrado.
   * El POS, los reportes y el e-commerce siguen leyendo de ahí.
   */
  private async applyStockDelta(
    m: EntityManager,
    params: {
      variantId: string;
      warehouseId: string;
      quantity: number;
      userId: string;
      tenantId: string;
      notes: string;
      referenceType?: string;
      referenceId?: string;
    },
    type: MovementType,
  ): Promise<void> {
    const variant = await m.getRepository(ProductVariant).findOne({
      where: { id: params.variantId, tenantId: params.tenantId },
    });
    if (!variant) return;

    const delta = type === MovementType.IN ? params.quantity : -params.quantity;
    // Los códigos ya los creó (o los marcó) quien llama: este servicio es
    // precisamente el que los maneja. El ledger mueve el agregado, deja el
    // movimiento en el historial y comprueba que las dos cuentas cuadren.
    await this.ledger.mover(m, {
      variantId: variant.id,
      warehouseId: params.warehouseId,
      cantidad: delta,
      // El origen que trae quien llama ya dice qué pasó —recepción por cajas,
      // ingreso directo, movimiento de un bulto—: se conserva tal cual para
      // que el historial siga nombrando las cosas por su nombre.
      motivo: (params.referenceType as MotivoMovimiento) ?? 'ADJUSTMENT',
      referenciaId: params.referenceId ?? null,
      notas: params.notes ?? null,
      usuarioId: params.userId ?? null,
      bultosYaMovidos: true,
      tenantId: params.tenantId,
    });
  }
}
