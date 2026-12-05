import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Lo que está hoy en una vitrina y no tenía puesto en Exhibición.
 *
 * Los puestos (`vitrina_plantilla`) solo los daba el botón «Exhibir». Lo que
 * llegó a la vitrina por un traslado normal quedó en la vitrina pero fuera de
 * la lista: en AMAWAD, cinco referencias (ADIDAS, CHANEL3, LOUBUT2, NIKEPR,
 * NIKESB). Se vendió la muestra del LOUBUT2 y la lista no lo mostraba.
 *
 * Desde ahora el ledger da el puesto a todo lo que entra a una vitrina; esto
 * pone al día lo que entró antes. Es la misma regla con que se llenó la tabla
 * al crearla, así que correrla otra vez no cambia nada.
 */
export class PuestoParaLoQueEstaEnVitrina1791600000000 implements MigrationInterface {
  name = 'PuestoParaLoQueEstaEnVitrina1791600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      INSERT INTO "vitrina_plantilla" ("tenant_id", "vitrina_id", "product_id")
      SELECT DISTINCT s.tenant_id, s.warehouse_id, pv.product_id
        FROM "stock" s
        JOIN "warehouses" w ON w.id = s.warehouse_id AND w.is_exhibition = true
        JOIN "product_variants" pv ON pv.id = s.variant_id
       WHERE s.quantity > 0
      ON CONFLICT DO NOTHING`);
  }

  public async down(): Promise<void> {
    // No se deshace: quitar puestos es decisión de la tienda, desde la pantalla.
  }
}
