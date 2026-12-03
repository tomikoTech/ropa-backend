import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * AMAWAD: la caja 26091500010130015 (FORCE ONE DRAKE 02 H, 24 pares) no se
 * dejaba abrir: «El stock agregado de la caja no alcanza para abrirla».
 *
 * La caja sí tiene sus 24 pares (Andrés la detalló el 2026-12-03: 6+6+6+4+2).
 * El agregado de FORCEO2-AZU en AMAWAD decía 23. El par se perdió así:
 *
 * - 15-sep: la cesión RRP-00001 sacó 1 par sin etiqueta y su anulación lo
 *   devolvió con una etiqueta nueva (26091500000010013) que no era ningún par
 *   físico. Quedaron 25 códigos para 24 pares.
 * - 18-nov: el cierre del conteo dio esa etiqueta fantasma por faltante, la
 *   dio de baja y además bajó el agregado de 24 a 23. El que sobraba era el
 *   código, no el par.
 *
 * Aquí solo se devuelve ese par al agregado, con su movimiento para que se
 * vea en el historial. La etiqueta fantasma queda dada de baja, como debe.
 * Solo aplica si todo sigue como se encontró: agregado en 23 y la caja
 * cerrada con 24.
 */
export class DevuelveParDeCajaDrake1791500000000 implements MigrationInterface {
  name = 'DevuelveParDeCajaDrake1791500000000';

  private nota =
    'Corrección: el conteo del 18-nov dio de baja una etiqueta sin par (26091500000010013) y bajó también la existencia. La caja 26091500010130015 tiene sus 24 pares.';

  private objetivo = `
    SELECT st."id" AS stock_id, st."tenant_id", st."variant_id", st."warehouse_id"
      FROM "stock" st
      JOIN "stock_units" su
        ON su."variant_id" = st."variant_id"
       AND su."warehouse_id" = st."warehouse_id"
       AND su."tenant_id" = st."tenant_id"
      JOIN "tenants" t ON t."id" = st."tenant_id"
     WHERE t."slug" = 'amawad'
       AND su."barcode" = '26091500010130015'
       AND su."kind" = 'BOX'
       AND su."status" = 'IN_STOCK'
       AND su."quantity" = 24`;

  public async up(queryRunner: QueryRunner): Promise<void> {
    const filas: {
      stock_id: string;
      tenant_id: string;
      variant_id: string;
      warehouse_id: string;
    }[] = await queryRunner.query(
      `${this.objetivo} AND st."quantity" = 23
         AND NOT EXISTS (SELECT 1 FROM "stock_movements" sm WHERE sm."notes" = $1)`,
      [this.nota],
    );
    if (filas.length !== 1) return;
    const f = filas[0];
    await queryRunner.query(
      `UPDATE "stock" SET "quantity" = "quantity" + 1, "updated_at" = now() WHERE "id" = $1`,
      [f.stock_id],
    );
    await queryRunner.query(
      `INSERT INTO "stock_movements"
         ("tenant_id", "variant_id", "warehouse_id", "movement_type", "quantity", "reference_type", "reference_id", "notes", "created_at")
       VALUES ($1, $2, $3, 'IN', 1, 'ADJUSTMENT', NULL, $4, now())`,
      [f.tenant_id, f.variant_id, f.warehouse_id, this.nota],
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    const filas: { stock_id: string }[] = await queryRunner.query(
      `${this.objetivo} AND st."quantity" = 24
         AND EXISTS (SELECT 1 FROM "stock_movements" sm WHERE sm."notes" = $1)`,
      [this.nota],
    );
    if (filas.length !== 1) return;
    await queryRunner.query(
      `UPDATE "stock" SET "quantity" = "quantity" - 1, "updated_at" = now() WHERE "id" = $1`,
      [filas[0].stock_id],
    );
    await queryRunner.query(
      `DELETE FROM "stock_movements" WHERE "notes" = $1`,
      [this.nota],
    );
  }
}
