import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * El rol «Producción (perfumería)» de Distri Amber ya puede crear compras.
 *
 * Andrea (2026-11-28): «necesito que César empiece a meter en las facturas
 * las esencias que van llegando». El rol se pensó para que César solo
 * recibiera lo que compraba el Admin; la plantilla ya cambió (`purchases: RCE`)
 * pero los roles existentes no se recalculan solos. Este es el único en prod
 * hecho con esa plantilla.
 *
 * Solo enciende «Crear» en Compras de ese rol; no toca nada más.
 */
export class ProduccionCreaCompras1791400000000 implements MigrationInterface {
  name = 'ProduccionCreaCompras1791400000000';

  private filtro = `
    rp."module" = 'purchases'
    AND rp."role_id" IN (
      SELECT ar."id"
        FROM "access_roles" ar
        JOIN "tenants" t ON t."id" = ar."tenant_id"
       WHERE t."slug" = 'distriamber'
         AND ar."template_key" = 'produccion'
    )`;

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "role_permissions" rp SET "can_create" = true WHERE ${this.filtro}`,
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `UPDATE "role_permissions" rp SET "can_create" = false WHERE ${this.filtro}`,
    );
  }
}
