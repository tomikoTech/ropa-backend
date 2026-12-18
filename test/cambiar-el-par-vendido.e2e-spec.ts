import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { DataSource } from 'typeorm';
import { setupTestApp, loginAsAdmin, teardownTestApp } from './helpers/setup';

/**
 * Cambiar el par de una venta ya hecha: «se le registró el código de otro
 * zapato», o «se lo cambió por otro».
 *
 * Lo que no puede pasar es que la cuenta no dé: **el par que vuelve entra a su
 * bodega con su código y el que se lleva sale de la suya**, y nada más.
 *
 * Antes, cambiar un par por otro de la misma talla no hacía nada: el servidor
 * veía la misma variante y la misma cantidad, lo tomaba por un cambio de
 * precio y la venta seguía con el par viejo. Y pedir un código no disponible
 * vendía otro par cualquiera sin avisar.
 */
describe('Cambiar el par vendido en una venta ya hecha (e2e)', () => {
  let app: INestApplication;
  let db: DataSource;
  let token: string;
  const ts = Date.now();
  const auth = () => ({ Authorization: `Bearer ${token}` });

  let warehouseId: string;
  let talla40: string;
  let talla41: string;
  let saleId: string;

  const pares = async (variantId: string) =>
    await db.query(
      `SELECT id, barcode, status::text AS status, warehouse_id
         FROM stock_units WHERE variant_id = $1 ORDER BY barcode`,
      [variantId],
    );

  const existencia = async (variantId: string) => {
    const [fila] = await db.query(
      `SELECT COALESCE(SUM(quantity),0)::int AS q FROM stock
        WHERE variant_id = $1 AND warehouse_id = $2`,
      [variantId, warehouseId],
    );
    return fila.q;
  };

  const lineas = async () =>
    await db.query(
      `SELECT variant_id, quantity, stock_unit_id, variant_size, unit_price::float AS precio
         FROM sale_items WHERE sale_id = $1`,
      [saleId],
    );

  const descuadres = async () => {
    const r = await request(app.getHttpServer())
      .get('/api/inventory/integridad')
      .set(auth())
      .expect(200);
    return (r.body.descuadres as { sku: string }[]).filter((d) =>
      d.sku?.startsWith('E2ECAMBIO'),
    );
  };

  beforeAll(async () => {
    app = await setupTestApp();
    db = app.get(DataSource);
    token = await loginAsAdmin(app);

    await request(app.getHttpServer())
      .patch('/api/store-settings')
      .set(auth())
      .send({ unitTrackingEnabled: true })
      .expect(200);

    const wh = await request(app.getHttpServer())
      .post('/api/inventory/warehouses')
      .set(auth())
      .send({ name: `E2E Cambio WH ${ts}`, isPosLocation: true })
      .expect(201);
    warehouseId = wh.body.id;

    const prod = await request(app.getHttpServer())
      .post('/api/products')
      .set(auth())
      .send({
        name: `E2ECAMBIO Tenis ${ts}`,
        basePrice: 200000,
        costPrice: 80000,
        variants: [
          { size: '40', color: 'Negro' },
          { size: '41', color: 'Negro' },
        ],
      })
      .expect(201);
    const variantes = prod.body.variants as {
      id: string;
      sizeName?: string;
      size?: string;
    }[];
    talla40 = variantes.find((v) => (v.sizeName ?? v.size) === '40')!.id;
    talla41 = variantes.find((v) => (v.sizeName ?? v.size) === '41')!.id;

    for (const variantId of [talla40, talla41]) {
      await request(app.getHttpServer())
        .post('/api/inventory/adjust')
        .set(auth())
        .send({
          variantId,
          warehouseId,
          quantity: 2,
          movementType: 'IN',
          notes: 'E2E cambio',
        })
        .expect(201);
    }
    expect(await pares(talla40)).toHaveLength(2);
    expect(await pares(talla41)).toHaveLength(2);

    // Se vende como en el mostrador: por la talla, sin escanear. El sistema
    // elige el par más antiguo.
    const venta = await request(app.getHttpServer())
      .post('/api/pos/sales')
      .set(auth())
      .send({
        warehouseId,
        items: [{ variantId: talla40, quantity: 1, unitPrice: 200000 }],
        payments: [{ method: 'EFECTIVO', amount: 200000 }],
      })
      .expect(201);
    saleId = venta.body.id;
  }, 120000);

  afterAll(async () => {
    await teardownTestApp();
  });

  it('por otro par de la misma talla: vuelve uno, sale el otro', async () => {
    const [primero, segundo] = await pares(talla40);
    const vendido = primero.status === 'SOLD' ? primero : segundo;
    const otro = vendido === primero ? segundo : primero;
    expect(vendido.status).toBe('SOLD');
    expect(await existencia(talla40)).toBe(1);

    await request(app.getHttpServer())
      .patch(`/api/pos/sales/${saleId}`)
      .set(auth())
      .send({
        items: [
          {
            variantId: talla40,
            quantity: 1,
            unitPrice: 200000,
            stockUnitIds: [otro.id],
          },
        ],
      })
      .expect(200);

    const despues = await pares(talla40);
    expect(despues.find((p) => p.id === vendido.id)!.status).toBe('IN_STOCK');
    expect(despues.find((p) => p.id === otro.id)!.status).toBe('SOLD');
    // La cuenta: sigue saliendo uno, ni más ni menos.
    expect(await existencia(talla40)).toBe(1);
    const [linea] = await lineas();
    expect(linea.stock_unit_id).toBe(otro.id);
    expect(await descuadres()).toEqual([]);

    const detalle = await request(app.getHttpServer())
      .get(`/api/pos/sales/${saleId}`)
      .set(auth())
      .expect(200);
    expect(detalle.body.items[0].unitBarcodes).toEqual([otro.barcode]);
  }, 60000);

  it('por un par de otra talla: la 40 vuelve completa y sale uno de la 41', async () => {
    const [de41] = await pares(talla41);
    await request(app.getHttpServer())
      .patch(`/api/pos/sales/${saleId}`)
      .set(auth())
      .send({
        items: [
          {
            variantId: talla41,
            quantity: 1,
            unitPrice: 210000,
            stockUnitIds: [de41.id],
          },
        ],
      })
      .expect(200);

    expect(await existencia(talla40)).toBe(2);
    expect(await existencia(talla41)).toBe(1);
    expect((await pares(talla40)).every((p) => p.status === 'IN_STOCK')).toBe(
      true,
    );
    expect((await pares(talla41)).find((p) => p.id === de41.id)!.status).toBe(
      'SOLD',
    );
    const [linea] = await lineas();
    expect(linea.variant_id).toBe(talla41);
    // La factura dice lo que se llevó, no lo que tenía antes.
    expect(linea.variant_size).toBe('41');
    expect(linea.precio).toBe(210000);
    expect(await descuadres()).toEqual([]);
  }, 60000);

  it('un código ya vendido no se cambia por otro par cualquiera', async () => {
    // Otra venta se lleva el último par de la 41.
    const [, libre] = await pares(talla41);
    await request(app.getHttpServer())
      .post('/api/pos/sales')
      .set(auth())
      .send({
        warehouseId,
        items: [
          {
            variantId: talla41,
            quantity: 1,
            unitPrice: 200000,
            stockUnitId: libre.id,
          },
        ],
        payments: [{ method: 'EFECTIVO', amount: 200000 }],
      })
      .expect(201);
    const antes = await lineas();
    const res = await request(app.getHttpServer())
      .patch(`/api/pos/sales/${saleId}`)
      .set(auth())
      .send({
        items: [
          {
            variantId: talla41,
            quantity: 1,
            unitPrice: 210000,
            stockUnitIds: [libre.id],
          },
        ],
      })
      .expect(400);
    expect(res.body.message).toMatch(/ya está vendido/);
    // Nada cambió: la transacción se deshizo entera.
    expect(await lineas()).toEqual(antes);
    expect(await existencia(talla40)).toBe(2);
    expect(await existencia(talla41)).toBe(0);
    expect(await descuadres()).toEqual([]);
  }, 60000);

  it('un código de otra talla se rechaza con su motivo', async () => {
    const [de40] = await pares(talla40);
    const res = await request(app.getHttpServer())
      .patch(`/api/pos/sales/${saleId}`)
      .set(auth())
      .send({
        items: [
          {
            variantId: talla41,
            quantity: 1,
            unitPrice: 210000,
            stockUnitIds: [de40.id],
          },
        ],
      })
      .expect(400);
    expect(res.body.message).toMatch(/otra talla/);
  }, 60000);

  it('cambiar solo el precio sigue sin mover el inventario', async () => {
    const movimientos = async () =>
      (
        await db.query(
          `SELECT count(*)::int AS n FROM stock_movements WHERE reference_id = $1`,
          [saleId],
        )
      )[0].n;
    const antes = await movimientos();
    const [linea] = await lineas();
    await request(app.getHttpServer())
      .patch(`/api/pos/sales/${saleId}`)
      .set(auth())
      .send({
        items: [
          {
            variantId: talla41,
            quantity: 1,
            unitPrice: 190000,
            stockUnitIds: [linea.stock_unit_id],
          },
        ],
      })
      .expect(200);
    expect(await movimientos()).toBe(antes);
    expect((await lineas())[0].precio).toBe(190000);
  }, 60000);
});
