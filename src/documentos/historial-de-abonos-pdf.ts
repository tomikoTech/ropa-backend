/**
 * El historial de abonos en papel: «esto es lo que me has abonado».
 *
 * Andrea (Distri Amber) lo pidió así: imprimir el historial de abonos de un
 * cliente, como ya se imprimía el estado de cuenta. En pantalla existía
 * —Cartera → Historial de abonos— pero no había cómo sacarlo.
 *
 * El estado de cuenta responde «qué debo»; este, «qué he pagado y cuándo».
 * Por eso va una línea por abono, en orden de fecha, y al final lo que queda
 * debiendo hoy: es la pregunta que sigue siempre.
 *
 * Solo dibuja. Los renglones llegan ya armados por `historialDeAbonos()`, con
 * los anulados y sus contra-abonos marcados.
 */
import PDFDocument from 'pdfkit';
import { plata, type DatosDeLaTienda } from './factura-pdf.js';
import type {
  RenglonDeAbono,
  ResumenDeAbonos,
} from '../cartera/historial-de-abonos.js';

export interface DatosDelHistorialDeAbonos {
  /** Sin cliente es el listado de todos: entonces va una columna con el nombre. */
  cliente?: {
    nombre: string;
    documento?: string | null;
    telefono?: string | null;
    /** Lo que debe hoy, en pesos. */
    saldo: number;
    facturasConSaldo: number;
  } | null;
  /** Días de la tienda, `YYYY-MM-DD`. */
  desde: string;
  hasta: string;
  generadoEl: string;
  /** Todos los renglones del periodo, de cualquier orden. */
  renglones: RenglonDeAbono[];
  resumen: ResumenDeAbonos;
  /** Hubo más abonos de los que cupieron: se dice en el papel. */
  truncado?: boolean;
}

const METODO: Record<string, string> = {
  EFECTIVO: 'Efectivo',
  TARJETA: 'Tarjeta',
  TRANSFERENCIA: 'Transferencia',
  MIXTO: 'Mixto',
  CREDITO: 'Crédito',
};
export const nombreDelMetodo = (m: string): string => METODO[m] ?? m;

/** `YYYY-MM-DD` → «12 dic 2026», sin pasar por `new Date` (que lo correría un día). */
const dia = (d: string): string => {
  const [a, m, n] = d.split('-').map(Number);
  if (!a || !m || !n) return d;
  const mes = [
    'ene',
    'feb',
    'mar',
    'abr',
    'may',
    'jun',
    'jul',
    'ago',
    'sep',
    'oct',
    'nov',
    'dic',
  ][m - 1];
  return `${n} ${mes} ${a}`;
};

const instante = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat('es-CO', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'America/Bogota',
  }).format(d);
};

const MARGEN = 40;
const ANCHO_CARTA = 612;
const ANCHO_UTIL = ANCHO_CARTA - MARGEN * 2;
const PIE = 730;

/**
 * Del más viejo al más nuevo: en papel se lee como un extracto, de arriba
 * abajo. La pantalla va al revés porque ahí se busca lo de hoy.
 */
export function enOrdenDeExtracto(
  renglones: RenglonDeAbono[],
): RenglonDeAbono[] {
  return [...renglones].sort(
    (a, b) => a.fecha.getTime() - b.fecha.getTime() || a.id.localeCompare(b.id),
  );
}

export function pdfDeHistorialDeAbonos(
  tienda: DatosDeLaTienda,
  datos: DatosDelHistorialDeAbonos,
  /** Las pruebas leen el texto: sin comprimir. */
  opciones: { comprimir?: boolean } = {},
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const titulo = datos.cliente
      ? `Historial de abonos · ${datos.cliente.nombre}`
      : 'Historial de abonos';
    const doc = new PDFDocument({
      size: 'LETTER',
      margin: MARGEN,
      compress: opciones.comprimir ?? true,
      info: { Title: titulo, Author: tienda.nombre },
    });
    const partes: Buffer[] = [];
    doc.on('data', (c: Buffer) => partes.push(c));
    doc.on('end', () => resolve(Buffer.concat(partes)));
    doc.on('error', reject);

    // ── Encabezado: la tienda, con su logo si lo tiene ────────────────
    let y = MARGEN;
    let xTexto = MARGEN;
    if (tienda.logo) {
      try {
        doc.image(tienda.logo, MARGEN, y, { fit: [70, 50] });
        xTexto = MARGEN + 82;
      } catch {
        // Un logo dañado no puede dejar sin el papel.
      }
    }
    doc
      .font('Helvetica-Bold')
      .fontSize(15)
      .fillColor('#000')
      .text(tienda.nombre, xTexto, y);
    doc.font('Helvetica').fontSize(8.5).fillColor('#555');
    const contacto = [
      tienda.direccion,
      tienda.ciudad,
      tienda.whatsapp && `WhatsApp ${tienda.whatsapp}`,
    ]
      .filter(Boolean)
      .join(' · ');
    if (contacto) doc.text(contacto, xTexto, doc.y);
    y = Math.max(doc.y, tienda.logo ? y + 50 : 0) + 10;

    doc
      .font('Helvetica-Bold')
      .fontSize(13)
      .fillColor('#000')
      .text('HISTORIAL DE ABONOS', MARGEN, y);
    doc
      .font('Helvetica')
      .fontSize(8.5)
      .fillColor('#555')
      .text(
        `${datos.desde <= '2000-01-01' ? `Todos los abonos hasta el ${dia(datos.hasta)}` : `Del ${dia(datos.desde)} al ${dia(datos.hasta)}`} · generado el ${instante(datos.generadoEl)}`,
        MARGEN,
        doc.y + 1,
      );
    y = doc.y + 8;

    if (datos.cliente) {
      const c = datos.cliente;
      doc
        .font('Helvetica-Bold')
        .fontSize(11)
        .fillColor('#000')
        .text(c.nombre, MARGEN, y);
      const detalle = [
        c.documento && `Doc. ${c.documento}`,
        c.telefono && `Tel. ${c.telefono}`,
      ]
        .filter(Boolean)
        .join(' · ');
      if (detalle)
        doc
          .font('Helvetica')
          .fontSize(8.5)
          .fillColor('#555')
          .text(detalle, MARGEN, doc.y);
      y = doc.y + 8;
    }
    doc
      .moveTo(MARGEN, y)
      .lineTo(ANCHO_CARTA - MARGEN, y)
      .strokeColor('#bbb')
      .stroke();
    y += 10;

    // ── Los números de arriba ─────────────────────────────────────────
    const cajas: { titulo: string; valor: string; color: string }[] = [
      {
        titulo: 'TOTAL ABONADO',
        valor: plata(datos.resumen.centavos / 100),
        color: '#e8f5e9',
      },
      {
        titulo: 'ABONOS',
        valor: String(datos.resumen.cuantos),
        color: '#f5f5f5',
      },
    ];
    if (datos.cliente) {
      cajas.push({
        titulo: 'SALDO PENDIENTE HOY',
        valor: plata(datos.cliente.saldo),
        color: datos.cliente.saldo > 0 ? '#fff4e5' : '#f5f5f5',
      });
    }
    const anchoCaja = (ANCHO_UTIL - 8 * (cajas.length - 1)) / cajas.length;
    cajas.forEach((c, i) => {
      const x = MARGEN + i * (anchoCaja + 8);
      doc.roundedRect(x, y, anchoCaja, 38, 3).fill(c.color);
      doc
        .fillColor('#666')
        .font('Helvetica')
        .fontSize(7.5)
        .text(c.titulo, x, y + 7, { width: anchoCaja, align: 'center' });
      doc
        .fillColor('#000')
        .font('Helvetica-Bold')
        .fontSize(13)
        .text(c.valor, x, y + 18, { width: anchoCaja, align: 'center' });
    });
    y += 50;

    // ── La tabla ───────────────────────────────────────────────────────
    const conCliente = !datos.cliente;
    const col = conCliente
      ? {
          fecha: MARGEN,
          cliente: MARGEN + 92,
          factura: MARGEN + 222,
          metodo: MARGEN + 302,
          recibio: MARGEN + 382,
          valor: MARGEN + 452,
          anchoValor: ANCHO_UTIL - 452,
        }
      : {
          fecha: MARGEN,
          cliente: 0,
          factura: MARGEN + 110,
          metodo: MARGEN + 210,
          recibio: MARGEN + 320,
          valor: MARGEN + 432,
          anchoValor: ANCHO_UTIL - 432,
        };

    const encabezado = (yy: number) => {
      doc
        .rect(MARGEN, yy - 3, ANCHO_UTIL, 15)
        .fill('#f0f0f0')
        .fillColor('#000');
      doc.font('Helvetica-Bold').fontSize(8);
      doc.text('Fecha', col.fecha + 4, yy);
      if (conCliente) doc.text('Cliente', col.cliente, yy);
      doc.text('Factura', col.factura, yy);
      doc.text('Método', col.metodo, yy);
      doc.text('Recibió', col.recibio, yy);
      doc.text('Valor', col.valor, yy, {
        width: col.anchoValor - 4,
        align: 'right',
      });
      return yy + 17;
    };
    const saltoSiHaceFalta = (alto: number) => {
      if (y + alto > PIE) {
        doc.addPage();
        y = encabezado(MARGEN);
      }
    };

    const renglones = enOrdenDeExtracto(datos.renglones);
    if (!renglones.length) {
      doc
        .font('Helvetica')
        .fontSize(11)
        .fillColor('#444')
        .text('En este periodo no hay abonos registrados.', MARGEN, y);
      y = doc.y + 10;
    } else {
      y = encabezado(y);
    }

    for (const r of renglones) {
      const metodo = [nombreDelMetodo(r.metodo), r.bancoNombre]
        .filter(Boolean)
        .join(' · ');
      const nota = r.esReverso
        ? 'Abono deshecho (contra-abono)'
        : r.anulado
          ? 'Anulado: no cuenta'
          : [r.referencia && `Ref. ${r.referencia}`, r.nota]
              .filter(Boolean)
              .join(' · ');
      const gris = r.anulado || r.esReverso;
      const cuando = instante(r.fecha.toISOString());
      const anchoFecha =
        (conCliente ? col.cliente : col.factura) - col.fecha - 8;
      const anchoMetodo = col.recibio - col.metodo - 6;
      doc.font('Helvetica').fontSize(8.5);
      // La fecha con hora o «Transferencia · Bancolombia» pueden ocupar dos
      // líneas: la fila crece con la más alta, si no se montan una en otra.
      const alto = Math.max(
        doc.heightOfString(cuando, { width: anchoFecha }),
        doc.heightOfString(metodo, { width: anchoMetodo }),
        10,
      );
      saltoSiHaceFalta(alto + (nota ? 12 : 2));
      doc.fillColor(gris ? '#888' : '#000');
      doc.text(cuando, col.fecha + 4, y, { width: anchoFecha });
      if (conCliente)
        doc.text(r.terceroNombre, col.cliente, y, {
          width: col.factura - col.cliente - 6,
          lineBreak: false,
          ellipsis: true,
        });
      doc.text(r.documento ?? '—', col.factura, y, {
        width: col.metodo - col.factura - 6,
        lineBreak: false,
        ellipsis: true,
      });
      doc.text(metodo, col.metodo, y, { width: anchoMetodo });
      doc.text(r.quien ?? '—', col.recibio, y, {
        width: col.valor - col.recibio - 6,
        lineBreak: false,
        ellipsis: true,
      });
      doc.font('Helvetica-Bold').text(plata(r.centavos / 100), col.valor, y, {
        width: col.anchoValor - 4,
        align: 'right',
        strike: r.anulado,
      });
      y += alto + 2;
      if (nota) {
        doc
          .font('Helvetica-Oblique')
          .fontSize(7.5)
          .fillColor(gris ? '#a00' : '#666');
        doc.text(nota, col.factura, y - 1, {
          width: ANCHO_CARTA - MARGEN - col.factura,
          lineBreak: false,
          ellipsis: true,
        });
        y += 10;
      }
      doc
        .moveTo(MARGEN, y)
        .lineTo(ANCHO_CARTA - MARGEN, y)
        .strokeColor('#eee')
        .stroke();
      y += 3;
    }
    doc.fillColor('#000');

    if (datos.truncado) {
      saltoSiHaceFalta(20);
      doc
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .fillColor('#a00')
        .text(
          'Hay más abonos en este periodo de los que caben aquí: achica el periodo para verlos todos.',
          MARGEN,
          y + 4,
        );
      y = doc.y + 4;
      doc.fillColor('#000');
    }

    // ── Totales por método y cierre ───────────────────────────────────
    saltoSiHaceFalta(
      30 + datos.resumen.porMetodo.length * 12 + (datos.cliente ? 18 : 0),
    );
    y += 8;
    doc
      .moveTo(MARGEN, y)
      .lineTo(ANCHO_CARTA - MARGEN, y)
      .strokeColor('#000')
      .stroke();
    y += 6;
    doc.font('Helvetica').fontSize(8.5).fillColor('#444');
    for (const m of datos.resumen.porMetodo) {
      doc.text(`${nombreDelMetodo(m.metodo)} (${m.cuantos})`, MARGEN + 260, y);
      doc.text(plata(m.centavos / 100), col.valor, y, {
        width: col.anchoValor - 4,
        align: 'right',
      });
      y += 12;
    }
    doc.font('Helvetica-Bold').fontSize(11).fillColor('#000');
    doc.text('TOTAL ABONADO', MARGEN + 260, y + 2);
    doc.text(plata(datos.resumen.centavos / 100), col.valor - 40, y + 2, {
      width: col.anchoValor + 36,
      align: 'right',
    });
    y += 18;
    if (datos.cliente) {
      doc.fillColor(datos.cliente.saldo > 0 ? '#a00' : '#000');
      doc.text('SALDO PENDIENTE HOY', MARGEN + 260, y + 2);
      doc.text(plata(datos.cliente.saldo), col.valor - 40, y + 2, {
        width: col.anchoValor + 36,
        align: 'right',
      });
      y += 16;
      doc.font('Helvetica').fontSize(8.5).fillColor('#555');
      doc.text(
        datos.cliente.saldo > 0
          ? `En ${datos.cliente.facturasConSaldo} factura${datos.cliente.facturasConSaldo === 1 ? '' : 's'}.`
          : 'A paz y salvo: no tiene saldo pendiente.',
        MARGEN + 260,
        y,
      );
    }
    doc.end();
  });
}
