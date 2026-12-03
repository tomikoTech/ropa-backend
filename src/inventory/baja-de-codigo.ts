/**
 * Cuánto baja la existencia al dar de baja **un código**.
 *
 * Normalmente, lo mismo que el código: un par es un par. Pero a veces hay más
 * códigos que existencia. Un ejemplo es una etiqueta que se creó sin que
 * hubiera un par detrás: en AMAWAD, la anulación de RRP-00001 dejó 25 códigos
 * para 24 pares. Ese código de más es el que el conteo da por faltante, y al
 * darlo de baja se estaba restando también un par que sí existía. La caja
 * 26091500010130015 quedó con 24 pares y existencia de 23, y no se dejaba
 * abrir (2026-12-03).
 *
 * Regla: la existencia solo baja lo que haga falta para no quedar por encima
 * de los códigos que siguen en inventario. Si sobran códigos, la baja se come
 * primero ese sobrante. Si faltan códigos (existencia sin etiqueta), no se
 * toca esa diferencia: se resta lo del código y nada más.
 *
 * Puro, sin base de datos: ver `baja-de-codigo.spec.ts`.
 */
export function cuantoBajaLaExistencia(input: {
  /** Unidades del código que se da de baja (1 un par, N una caja). */
  delCodigo: number;
  /** La existencia (`stock.quantity`) de esa variante en esa bodega. */
  existencia: number;
  /** Suma de los códigos en inventario de esa variante y bodega, incluido este. */
  enCodigos: number;
}): number {
  const { delCodigo, existencia, enCodigos } = input;
  if (delCodigo <= 0) return 0;
  const sobran = Math.max(0, enCodigos - Math.max(0, existencia));
  return Math.max(0, Math.min(delCodigo - sobran, existencia));
}
