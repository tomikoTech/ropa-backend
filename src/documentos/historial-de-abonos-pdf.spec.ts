import {
  pdfDeHistorialDeAbonos,
  enOrdenDeExtracto,
} from './historial-de-abonos-pdf.js';
import {
  historialDeAbonos,
  type AbonoCrudo,
} from '../cartera/historial-de-abonos.js';
import { textoPorPagina } from './texto-del-pdf.js';

const tienda = { nombre: 'Distri Amber', muestraCodigos: false };
const abono = (i: number, extra: Partial<AbonoCrudo> = {}): AbonoCrudo => ({
  id: `a${String(i).padStart(4, '0')}`,
  fecha: new Date(Date.UTC(2026, 11, 1 + (i % 18), 15, 0)),
  centavos: 5_000_000,
  metodo: i % 2 ? 'TRANSFERENCIA' : 'EFECTIVO',
  terceroId: 'c1',
  terceroNombre: 'Andrea Pérez',
  documento: `FE-${800 + i}`,
  cuentaId: `cta${i}`,
  referencia: null,
  bancoNombre: null,
  quien: 'Valentina',
  nota: null,
  reversaDe: null,
  loteId: null,
  comprobanteUrl: null,
  ...extra,
});
const armar = (abonos: AbonoCrudo[], conCliente = true) => {
  const h = historialDeAbonos(abonos);
  return {
    cliente: conCliente
      ? {
          nombre: 'Andrea Pérez',
          documento: '123',
          telefono: '3001234567',
          saldo: 350_000,
          facturasConSaldo: 2,
        }
      : null,
    desde: '2026-12-01',
    hasta: '2026-12-19',
    generadoEl: '2026-12-19T15:00:00Z',
    renglones: h.dias.flatMap((d) => d.renglones),
    resumen: h.resumen,
  };
};
const paginas = (b: Buffer) =>
  (b.toString('latin1').match(/\/Type \/Page[^s]/g) ?? []).length;

describe('pdfDeHistorialDeAbonos', () => {
  it('trae los abonos del cliente, el total abonado y lo que debe hoy', async () => {
    const b = await pdfDeHistorialDeAbonos(
      tienda,
      armar([abono(1), abono(2)]),
      { comprimir: false },
    );
    const texto = textoPorPagina(b).join(' ');
    expect(texto).toContain('HISTORIAL DE ABONOS');
    expect(texto).toContain('Andrea Pérez');
    expect(texto).toContain('FE-801');
    expect(texto).toContain('Transferencia');
    expect(texto).toContain('$ 100.000'); // total abonado
    expect(texto).toContain('SALDO PENDIENTE HOY');
    expect(texto).toContain('$ 350.000');
  });

  it('un abono deshecho sale marcado y no suma', async () => {
    const b = await pdfDeHistorialDeAbonos(
      tienda,
      armar([
        abono(1),
        abono(2),
        abono(3, { id: 'rev', centavos: -5_000_000, reversaDe: 'a0002' }),
      ]),
      { comprimir: false },
    );
    const texto = textoPorPagina(b).join(' ');
    expect(texto).toContain('Anulado: no cuenta');
    expect(texto).toContain('contra-abono');
    expect(texto).toMatch(/TOTAL ABONADO.*\$ 50\.000/);
  });

  it('cien abonos pasan de una hoja; sin cliente no pide saldo', async () => {
    const b = await pdfDeHistorialDeAbonos(
      tienda,
      armar(
        Array.from({ length: 100 }, (_, i) => abono(i)),
        false,
      ),
      { comprimir: false },
    );
    expect(paginas(b)).toBeGreaterThan(1);
    expect(textoPorPagina(b).join(' ')).not.toContain('SALDO PENDIENTE');
  });

  it('sin abonos no se cae', async () => {
    const b = await pdfDeHistorialDeAbonos(tienda, armar([]), {
      comprimir: false,
    });
    expect(textoPorPagina(b).join(' ')).toContain('no hay abonos');
  });

  it('en papel va del más viejo al más nuevo', () => {
    const h = historialDeAbonos([abono(5), abono(1), abono(3)]);
    const orden = enOrdenDeExtracto(h.dias.flatMap((d) => d.renglones)).map(
      (r) => r.id,
    );
    expect(orden).toEqual(['a0001', 'a0003', 'a0005']);
  });
});
