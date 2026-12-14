/**
 * Une dos bodegas en una: todo lo que hay en `DESDE` pasa a `HACIA`, y `DESDE`
 * se desactiva.
 *
 * Lo pidió Distri Amber el 14-dic-2026: en octubre separaron LOCALES (la
 * mercancía de sus locales, con su propio enlace de pedidos) de la bodega
 * principal, y ahora quieren un solo inventario y un solo enlace.
 *
 * Qué hace:
 *  - Cada talla con existencia en `DESDE` se **traslada** por el ledger, como
 *    cualquier traslado de la app: queda una remisión (un número, un renglón
 *    por talla) y en el historial se lee de dónde vino cada unidad. Si la
 *    tienda lleva códigos por par, el par conserva el suyo.
 *  - Los pedidos web **pendientes** atados a `DESDE` pasan a `HACIA`: al
 *    aceptarlos, la venta sale de donde ahora está la mercancía.
 *  - `DESDE` se desactiva y deja de ser privada. Conserva su `codigo_web`:
 *    el enlace que los locales tienen guardado abre el catálogo de todos (ver
 *    `bodegaDelEnlace` en `storefront.service.ts`).
 *
 * No toca: ventas, pedidos ya aceptados o cancelados, ni el historial. Se
 * detiene si en `DESDE` hay existencia negativa, apartados activos, traslados
 * en camino o solicitudes abiertas: eso lo decide la tienda, no un script.
 *
 * Por defecto **no toca nada**: imprime lo que haría. Para aplicarlo:
 *
 *   TENANT=distriamber DESDE=LOCALES HACIA=DistriAmber \
 *     node dist/seeds/unificar-bodegas.js
 *   MODE=apply CONFIRM_TENANT=distriamber TENANT=distriamber DESDE=LOCALES \
 *     HACIA=DistriAmber node dist/seeds/unificar-bodegas.js
 */
import 'dotenv/config';
import { EntityManager } from 'typeorm';
import { AppDataSource } from '../config/data-source.js';
import { StockLedgerService } from '../inventory/ledger/stock-ledger.service.js';
import { StockIntegrityService } from '../inventory/ledger/stock-integrity.service.js';
import { StockTransfer } from '../inventory/entities/stock-transfer.entity.js';

interface Fila {
  variant_id: string;
  quantity: number;
  producto: string;
  talla: string | null;
}

async function main() {
  const slug = process.env.TENANT?.trim();
  const desdeNombre = process.env.DESDE?.trim();
  const haciaNombre = process.env.HACIA?.trim();
  const aplicar = process.env.MODE === 'apply';
  if (!slug || !desdeNombre || !haciaNombre) {
    throw new Error(
      'Faltan TENANT, DESDE y HACIA (nombres exactos de las bodegas).',
    );
  }
  if (aplicar && process.env.CONFIRM_TENANT !== slug) {
    throw new Error(
      `Para aplicar hay que repetir el nombre: CONFIRM_TENANT=${slug}`,
    );
  }

  await AppDataSource.initialize();
  try {
    const [tenant] = await AppDataSource.query<{ id: string; name: string }[]>(
      `SELECT id, name FROM tenants WHERE slug = $1`,
      [slug],
    );
    if (!tenant) throw new Error(`No hay tienda con slug «${slug}».`);
    const bodega = async (nombre: string) => {
      const filas = await AppDataSource.query<
        {
          id: string;
          name: string;
          is_active: boolean;
          is_private: boolean;
          codigo_web: string | null;
        }[]
      >(
        `SELECT id, name, is_active, is_private, codigo_web FROM warehouses
          WHERE tenant_id = $1 AND name = $2`,
        [tenant.id, nombre],
      );
      if (filas.length !== 1)
        throw new Error(
          `Bodega «${nombre}»: hay ${filas.length} con ese nombre exacto en ${tenant.name}.`,
        );
      return filas[0];
    };
    const desde = await bodega(desdeNombre);
    const hacia = await bodega(haciaNombre);
    if (desde.id === hacia.id)
      throw new Error('DESDE y HACIA son la misma bodega.');
    if (!hacia.is_active)
      throw new Error(`«${hacia.name}» está desactivada: no puede recibir.`);

    const ledger = new StockLedgerService(
      AppDataSource,
      new StockIntegrityService(AppDataSource),
    );

    const plan = async (m: EntityManager) => {
      const filas = await m.query<Fila[]>(
        `SELECT s.variant_id, s.quantity, p.name AS producto, sz.name AS talla
           FROM stock s
           JOIN product_variants v ON v.id = s.variant_id
           JOIN products p ON p.id = v.product_id
           LEFT JOIN sizes sz ON sz.id = v.size_id
          WHERE s.tenant_id = $1 AND s.warehouse_id = $2 AND s.quantity <> 0
          ORDER BY p.name, sz.name`,
        [tenant.id, desde.id],
      );
      const cuenta = async (sql: string) =>
        Number(
          (await m.query<{ n: string }[]>(sql, [tenant.id, desde.id]))[0].n,
        );
      const bloqueos = {
        negativos: filas.filter((f) => Number(f.quantity) < 0).length,
        apartados: await cuenta(
          `SELECT count(*) n FROM reservations WHERE tenant_id = $1 AND warehouse_id = $2 AND status = 'ACTIVE'`,
        ),
        enCamino: await cuenta(
          `SELECT count(*) n FROM stock_transfers WHERE tenant_id = $1
             AND (from_warehouse_id = $2 OR to_warehouse_id = $2)
             AND status NOT IN ('RECEIVED', 'CANCELLED', 'REJECTED', 'RETURNED')`,
        ),
        solicitudes: await cuenta(
          `SELECT count(*) n FROM internal_requests WHERE tenant_id = $1
             AND (source_warehouse_id = $2 OR destination_warehouse_id = $2)
             AND status NOT IN ('RECEIVED', 'RETURNED', 'CANCELLED')`,
        ),
      };
      const pedidos = await cuenta(
        `SELECT count(*) n FROM ecommerce_orders WHERE tenant_id = $1 AND warehouse_id = $2 AND status = 'PENDING'`,
      );
      return {
        filas: filas.filter((f) => Number(f.quantity) > 0),
        bloqueos,
        pedidos,
      };
    };

    const imprimir = (p: Awaited<ReturnType<typeof plan>>) => {
      const unidades = p.filas.reduce((s, f) => s + Number(f.quantity), 0);
      console.log(`\n${tenant.name}: «${desde.name}» → «${hacia.name}»`);
      console.log(
        `  ${p.filas.length} tallas, ${unidades} unidades a trasladar`,
      );
      console.log(
        `  ${p.pedidos} pedidos web pendientes pasan a «${hacia.name}»`,
      );
      console.log(
        `  «${desde.name}» queda desactivada${desde.codigo_web ? `; su enlace (${desde.codigo_web}) abrirá el catálogo de todos` : ''}`,
      );
      for (const f of p.filas.slice(0, 15))
        console.log(
          `    ${String(f.quantity).padStart(5)}  ${f.producto}${f.talla ? ` · ${f.talla}` : ''}`,
        );
      if (p.filas.length > 15)
        console.log(`    … y ${p.filas.length - 15} más`);
      const b = p.bloqueos;
      const motivos = [
        b.negativos && `${b.negativos} tallas en negativo`,
        b.apartados && `${b.apartados} apartados activos`,
        b.enCamino && `${b.enCamino} traslados en camino`,
        b.solicitudes && `${b.solicitudes} solicitudes abiertas`,
      ].filter(Boolean);
      return motivos as string[];
    };

    const previo = await plan(AppDataSource.manager);
    const motivos = imprimir(previo);
    if (motivos.length) {
      console.log(`\nNo se puede unificar todavía: ${motivos.join(', ')}.`);
      process.exitCode = 1;
      return;
    }
    if (!aplicar) {
      console.log(
        '\nEnsayo: no se tocó nada. Para aplicar: MODE=apply CONFIRM_TENANT=' +
          slug,
      );
      return;
    }

    await AppDataSource.transaction(async (m) => {
      // Se recalcula adentro: la tienda puede estar vendiendo mientras corre.
      const p = await plan(m);
      const bloqueada = imprimir(p);
      if (bloqueada.length)
        throw new Error(`Cambió mientras corría: ${bloqueada.join(', ')}.`);

      await m.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `stock-transfer-number:${tenant.id}`,
      ]);
      const [{ max }] = await m.query<{ max: string | null }[]>(
        `SELECT MAX(CAST(substring(transfer_number FROM '^TR-0*([0-9]+)') AS integer)) AS max
           FROM stock_transfers WHERE tenant_id = $1`,
        [tenant.id],
      );
      const numero = `TR-${String(Number(max ?? 0) + 1).padStart(5, '0')}`;
      const notas = `Unificación de inventarios: «${desde.name}» pasa a «${hacia.name}»`;
      const ahora = new Date();
      const repo = m.getRepository(StockTransfer);

      let renglon = 0;
      for (const f of p.filas) {
        renglon += 1;
        const traslado = await repo.save(
          repo.create({
            transferNumber: `${numero}-${renglon}`,
            type: 'TRANSFER',
            status: 'RECEIVED',
            variantId: f.variant_id,
            fromWarehouseId: desde.id,
            toWarehouseId: hacia.id,
            quantity: Number(f.quantity),
            notes: notas,
            receivedAt: ahora,
            tenantId: tenant.id,
          }),
        );
        await ledger.trasladar(m, {
          variantId: f.variant_id,
          desdeWarehouseId: desde.id,
          hastaWarehouseId: hacia.id,
          cantidad: Number(f.quantity),
          motivo: 'TRANSFER_OUT',
          referenciaId: traslado.id,
          notas,
          tenantId: tenant.id,
        });
      }

      await m.query(
        `UPDATE ecommerce_orders SET warehouse_id = $3
          WHERE tenant_id = $1 AND warehouse_id = $2 AND status = 'PENDING'`,
        [tenant.id, desde.id, hacia.id],
      );
      await m.query(
        `UPDATE warehouses SET is_active = false, is_private = false WHERE id = $1`,
        [desde.id],
      );
      // Quien solo tenía asignada la bodega vieja no se queda sin ninguna.
      await m.query(
        `INSERT INTO user_warehouses (user_id, warehouse_id)
         SELECT uw.user_id, $2 FROM user_warehouses uw
          WHERE uw.warehouse_id = $1
         ON CONFLICT DO NOTHING`,
        [desde.id, hacia.id],
      );

      const [{ resta }] = await m.query<{ resta: string }[]>(
        `SELECT COALESCE(SUM(quantity), 0) AS resta FROM stock WHERE warehouse_id = $1`,
        [desde.id],
      );
      if (Number(resta) !== 0)
        throw new Error(
          `Quedaron ${resta} unidades en «${desde.name}»: no se aplicó nada.`,
        );
      console.log(`\nAplicado: remisión ${numero} (${renglon} renglones).`);
    });
  } finally {
    await AppDataSource.destroy();
  }
}

main().catch((e: Error) => {
  console.error(`\n${e.message}`);
  process.exit(1);
});
