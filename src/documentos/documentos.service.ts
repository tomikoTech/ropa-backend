/**
 * Los documentos que se le mandan al cliente: factura y estado de cuenta.
 *
 * Se generan en PDF, se alojan en R2 y se devuelve **el enlace**. Es lo que
 * hace posible mandarlos por WhatsApp: `wa.me` solo lleva texto, así que el
 * mensaje va corto —número, total y el enlace— y el cliente abre el PDF en el
 * celular, lo guarda o lo reenvía.
 *
 * El enlace es público pero **inadivinable** (R2 le pone un nombre aleatorio a
 * cada archivo): es el mismo modelo que «cualquiera con el enlace» de Drive, y
 * el mismo con el que ya viven las fotos de los productos. Una factura tiene el
 * nombre del cliente y su teléfono, así que el enlace no se publica en ningún
 * listado ni se puede recorrer: solo lo tiene quien lo recibió.
 */
import { perfilDelNegocio } from '../tienda/perfil-del-negocio.js';
import {
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { PosService } from '../pos/pos.service.js';
import { ConsignmentsService } from '../consignments/consignments.service.js';
import { R2Service } from '../uploads/r2.service.js';
import { StoreSettings } from '../storefront/entities/store-settings.entity.js';
import { Tenant } from '../tenants/entities/tenant.entity.js';
import {
  pdfDeFactura,
  type DatosDeFactura,
  type DatosDeLaTienda,
} from './factura-pdf.js';
import { pdfDeEstadoDeCuenta } from './estado-de-cuenta-pdf.js';
import { pdfDeHistorialDeAbonos } from './historial-de-abonos-pdf.js';
import { CarteraService } from '../cartera/cartera.service.js';
import { facturaDeTerceros, nombreDelArchivo } from './factura-de-terceros.js';

@Injectable()
export class DocumentosService {
  constructor(
    private readonly pos: PosService,
    private readonly terceros: ConsignmentsService,
    private readonly r2: R2Service,
    private readonly cartera: CarteraService,
    @InjectRepository(StoreSettings)
    private readonly settingsRepo: Repository<StoreSettings>,
    @InjectRepository(Tenant)
    private readonly tenantRepo: Repository<Tenant>,
  ) {}

  /**
   * La factura de una venta, como enlace a un PDF.
   *
   * `terceros`: las filas de `consignments` que salieron en el **mismo
   * ticket**. Una tienda puede vender un par propio y otro de un colega en la
   * misma cuenta; el cliente pagó una sola y la factura que recibe tiene que
   * decir las dos cosas. Se suman al final, sin descuento ni IVA, igual que
   * en el papel del punto de venta.
   */
  async enlaceDeFactura(
    saleId: string,
    tenantId: string,
    terceros: string[] = [],
  ): Promise<{ url: string; total: number; saldo: number }> {
    const venta = await this.pos.findOne(saleId, tenantId);
    const tienda = await this.datosDeLaTienda(tenantId);
    let deTerceros: DatosDeFactura | null = null;
    if (terceros.length) {
      const { filas, abonos } = await this.terceros.paraFactura(
        terceros,
        tenantId,
      );
      deTerceros = facturaDeTerceros(filas, abonos);
    }

    const pagado = (venta.payments ?? []).reduce(
      (s, p) => s + Number(p.amount),
      0,
    );
    const total = Number(venta.total);
    const cartera = venta.accountsReceivable?.[0];
    // El saldo sale de cartera si la hay: es la fuente de verdad de lo que se
    // debe. Si no hay cartera, la venta está pagada o pendiente sin crédito.
    const saldo = cartera
      ? Math.max(0, Number(cartera.totalAmount) - Number(cartera.paidAmount))
      : venta.isPaid
        ? 0
        : Math.max(0, total - pagado);

    const totalConTerceros = total + (deTerceros?.total ?? 0);
    const saldoConTerceros = saldo + (deTerceros?.saldo ?? 0);
    const pdf = await pdfDeFactura(tienda, {
      numero: venta.invoiceNumber || venta.saleNumber,
      fecha: venta.createdAt.toISOString(),
      vence: cartera?.dueDate ?? null,
      cliente: venta.client
        ? `${venta.client.firstName ?? ''} ${venta.client.lastName ?? ''}`.trim() ||
          'Consumidor final'
        : 'Consumidor final',
      // El consumidor final es un cliente genérico con un documento de ceros:
      // imprimírselo es imprimir basura.
      documento:
        venta.client && !venta.client.isGeneric
          ? venta.client.documentNumber
          : null,
      telefono: venta.client?.phone ?? null,
      direccion: venta.client?.address ?? null,
      renglones: [
        ...(venta.items ?? []).map((it) => ({
          nombre: it.productName,
          detalle:
            [it.variantSize, it.variantColor].filter(Boolean).join(' / ') ||
            null,
          codigo: it.variant?.barcode ?? null,
          cantidad: it.quantity,
          precioUnitario: Number(it.unitPrice),
          total: Number(it.lineTotal),
          // Lo que el renglón guardó el día de la venta: una caja sigue
          // siendo una caja aunque después se haya abierto.
          esCaja: it.unitKind === 'BOX',
          precioDeLista:
            it.listUnitPrice != null ? Number(it.listUnitPrice) : null,
          descuentoPorcentaje: Number(it.discountPercent) || 0,
        })),
        ...(deTerceros?.renglones ?? []),
      ],
      subtotal: Number(venta.subtotal) + (deTerceros?.subtotal ?? 0),
      descuento: Number(venta.discountAmount),
      iva: Number(venta.taxAmount),
      total: totalConTerceros,
      pagado: totalConTerceros - saldoConTerceros,
      saldo: saldoConTerceros,
      // La nota de la venta **y** la del crédito: Andrea escribía «descuento
      // incluido» en la nota del crédito y no salía en ningún papel.
      notas:
        [venta.notes, cartera?.notes]
          .filter((n) => n && String(n).trim())
          .join('\n') || null,
    });

    return {
      url: await this.subir(tenantId, `facturas/${venta.id}.pdf`, pdf),
      total: totalConTerceros,
      saldo: saldoConTerceros,
    };
  }

  /**
   * El comprobante de una venta de terceros, como enlace a un PDF.
   *
   * Recibe **varios** ids porque un ticket del punto de venta con tres
   * productos de tercero son tres filas, y el cliente quiere una sola factura.
   * Devuelve también el número y los totales: el mensaje de WhatsApp los
   * necesita y en el frontend no existen —las filas no tienen consecutivo—.
   */
  async enlaceDeFacturaDeTerceros(
    ids: string[],
    tenantId: string,
  ): Promise<{ url: string; numero: string; total: number; saldo: number }> {
    const { filas, abonos } = await this.terceros.paraFactura(ids, tenantId);
    const tienda = await this.datosDeLaTienda(tenantId);
    const datos = facturaDeTerceros(filas, abonos);
    const pdf = await pdfDeFactura(tienda, datos);
    return {
      url: await this.subir(tenantId, nombreDelArchivo(ids), pdf),
      numero: datos.numero,
      total: datos.total,
      saldo: datos.saldo,
    };
  }

  /** El estado de cuenta de un cliente, como enlace a un PDF. */
  async enlaceDeEstadoDeCuenta(
    clientId: string,
    tenantId: string,
    opts?: { soloPendientes?: boolean },
  ): Promise<{ url: string }> {
    const estado = await this.pos.getClientStatement(clientId, tenantId, opts);
    if (!estado.client) throw new NotFoundException('Cliente no encontrado');
    const tienda = await this.datosDeLaTienda(tenantId);

    const pdf = await pdfDeEstadoDeCuenta(tienda, {
      cliente: estado.client.name,
      documento: estado.client.documentNumber,
      telefono: estado.client.phone,
      generadoEl: new Date().toISOString(),
      facturas: estado.invoices.map((f) => ({
        numero: f.invoiceNumber ?? '—',
        fecha: new Date(f.date).toISOString(),
        vence: f.dueDate ? String(f.dueDate) : null,
        total: f.total,
        pagado: f.paidAmount,
        saldo: f.balance,
        estado: f.paymentStatus as 'PAID' | 'PARTIAL' | 'PENDING',
        renglones: f.items.map((it) => ({
          nombre: it.name,
          detalle: [it.size, it.color].filter(Boolean).join(' / ') || null,
          cantidad: it.quantity,
          total: it.lineTotal,
          esCaja: it.unitKind === 'BOX',
        })),
      })),
      rotuloDeUnidades: tienda.rotuloDeUnidades,
      totalFacturado: estado.totals.totalCredit,
      totalPagado: estado.totals.totalPaid,
      deuda: estado.totals.totalDebt,
      soloPendientes: estado.soloPendientes,
    });

    // Nombre aparte: si no, mandar el de cobro pisaba el enlace del completo
    // que ya se había mandado a ese mismo cliente.
    const archivo = estado.soloPendientes ? `${clientId}-pendiente` : clientId;
    return {
      url: await this.subir(tenantId, `estados-de-cuenta/${archivo}.pdf`, pdf),
    };
  }

  /**
   * El historial de abonos —de un cliente o de todos— en PDF, para imprimir.
   * No se sube a R2: se abre en el navegador y se imprime o se guarda.
   */
  async pdfDeHistorialDeAbonos(
    tenantId: string,
    filtro: { clienteId?: string; desde?: string; hasta?: string },
  ): Promise<Buffer> {
    const cliente = filtro.clienteId
      ? await this.cartera.clienteDelHistorial(tenantId, filtro.clienteId)
      : null;
    if (filtro.clienteId && !cliente)
      throw new NotFoundException('Cliente no encontrado');
    const historial = await this.cartera.abonosDeClientes(tenantId, {
      terceroId: filtro.clienteId,
      desde: filtro.desde,
      hasta: filtro.hasta,
    });
    return pdfDeHistorialDeAbonos(await this.datosDeLaTienda(tenantId), {
      cliente,
      desde: historial.desde,
      hasta: historial.hasta,
      generadoEl: new Date().toISOString(),
      renglones: historial.dias.flatMap((d) => d.renglones),
      resumen: historial.resumen,
      truncado: historial.truncado,
    });
  }

  /**
   * Sube el PDF con **nombre fijo**: regenerarlo reemplaza al anterior.
   *
   * Mandar la misma factura cinco veces por WhatsApp eran cinco archivos para
   * siempre. Ahora son uno, y el enlace no cambia aunque se regenere —así el
   * cliente que guardó el enlace de ayer ve la factura de hoy—.
   *
   * Lo que sí queda pendiente es **cuánto tiempo viven**: eso lo decide una
   * regla de ciclo de vida del bucket (`documentos/` → borrar a los 60 días),
   * que se configura en el panel de R2 y no en código. Ver `R2-CICLO-DE-VIDA`
   * en la documentación.
   */
  private async subir(
    tenantId: string,
    nombre: string,
    pdf: Buffer,
  ): Promise<string> {
    if (!this.r2.isConfigured()) {
      // Sin dónde alojarlo no hay enlace que mandar. Se dice claro en vez de
      // devolver una URL rota que el cliente abre y no encuentra nada.
      throw new ServiceUnavailableException(
        'El almacenamiento de archivos no está configurado: no se puede generar el enlace del PDF.',
      );
    }
    const tenant = await this.tenantRepo.findOne({ where: { id: tenantId } });
    const slug = (tenant?.slug ?? tenantId).replace(/[^a-z0-9-]/gi, '');
    const url = await this.r2.uploadConNombre(
      `documentos/${slug}/${nombre}`,
      pdf,
      'application/pdf',
    );
    // El nombre es fijo pero el enlace no: `?v=` cambia con cada generación.
    // Pasó en AMAWAD: abonaron, mandaron el estado de cuenta otra vez y el
    // celular abrió el PDF que ya tenía guardado —el de antes del abono— y
    // «el abono no se hizo». R2 ignora la cola para buscar el archivo, así
    // que sigue siendo un solo objeto; lo que se evita es la caché del
    // teléfono, de WhatsApp y del borde de Cloudflare.
    return `${url}?v=${Date.now()}`;
  }

  /** El encabezado de la tienda, con el logo ya descargado. */
  private async datosDeLaTienda(tenantId: string): Promise<DatosDeLaTienda> {
    const s = await this.settingsRepo.findOne({ where: { tenantId } });
    return {
      nombre: s?.storeName || 'Mi tienda',
      logo: await this.logo(s?.logoUrl),
      direccion: s?.address ?? null,
      ciudad:
        [s?.storeCityName, s?.storeDepartment].filter(Boolean).join(', ') ||
        null,
      whatsapp: s?.whatsappNumber ?? null,
      lema: s?.invoiceTagline ?? null,
      notaAlPie: s?.invoiceFooterNote ?? null,
      notaAlPieSoloSinDescuento: s?.notaAlPieSoloSinDescuento ?? false,
      notaDeVencimiento: s?.invoiceDueNote ?? null,
      agradecimiento: s?.invoiceThankYouNote ?? null,
      muestraCodigos: s?.invoiceShowCodes ?? true,
      // Pares o unidades lo decide el perfil de la tienda: una zapatería con
      // bultos cuenta pares; una perfumería, unidades, diga lo que diga el
      // interruptor de cajas.
      rotuloDeUnidades: perfilDelNegocio(s).rotuloDeUnidades,
    };
  }

  /**
   * El logo, descargado. Sin logo —o si tarda— la factura sale sin él: un
   * logo que no llega no puede dejar al cliente sin su factura.
   */
  private async logo(url?: string | null): Promise<Buffer | null> {
    if (!url) return null;
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) return null;
      const tipo = r.headers.get('content-type') ?? '';
      // pdfkit solo entiende PNG y JPEG. Un WebP o un SVG lo tumbarían.
      if (!/png|jpe?g/.test(tipo)) return null;
      return Buffer.from(await r.arrayBuffer());
    } catch {
      return null;
    }
  }
}
