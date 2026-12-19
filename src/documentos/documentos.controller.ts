import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { isUUID } from 'class-validator';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { TenantId } from '../common/decorators/tenant-id.decorator.js';
import { DocumentosService } from './documentos.service.js';
import {
  FacturaDeTercerosDto,
  FacturaDeVentaDto,
} from './dto/factura-de-terceros.dto.js';

/**
 * `POST` y no `GET` a propósito: cada llamada **genera y sube** un archivo.
 * Un GET lo prefetcharía el navegador, lo cachearía un proxy y lo repetiría un
 * refresco, y cada repetición es un PDF más en R2.
 */
@ApiTags('Documentos')
@ApiBearerAuth()
@Controller('documentos')
export class DocumentosController {
  constructor(private readonly documentos: DocumentosService) {}

  @Post('ventas/:id/factura')
  @ApiOperation({
    summary: 'Factura en PDF, como enlace para mandar por WhatsApp',
    description:
      'Genera el PDF, lo aloja y devuelve el enlace. El mensaje de WhatsApp lleva el enlace en vez del texto de la factura.',
  })
  factura(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FacturaDeVentaDto,
    @TenantId() tenantId: string,
  ) {
    return this.documentos.enlaceDeFactura(id, tenantId, dto.terceros ?? []);
  }

  @Post('terceros/factura')
  @ApiOperation({
    summary:
      'Comprobante de una venta de terceros en PDF, como enlace para WhatsApp',
    description:
      'Recibe los ids de las filas del ticket (una o varias) y devuelve el enlace, el número y los totales.',
  })
  facturaDeTerceros(
    @Body() dto: FacturaDeTercerosDto,
    @TenantId() tenantId: string,
  ) {
    return this.documentos.enlaceDeFacturaDeTerceros(dto.ids, tenantId);
  }

  /**
   * `GET` y sin subir nada: es para imprimir. Se abre en una pestaña con
   * ticket de descarga (`?token=`) y el navegador lo muestra.
   */
  @Get('abonos')
  @ApiOperation({
    summary:
      'Historial de abonos en PDF, para imprimir (de un cliente o de todos)',
  })
  async historialDeAbonos(
    @TenantId() tenantId: string,
    @Res() res: Response,
    @Query('clienteId') clienteId?: string,
    @Query('desde') desde?: string,
    @Query('hasta') hasta?: string,
  ) {
    if (clienteId && !isUUID(clienteId))
      throw new BadRequestException('Cliente inválido');
    const pdf = await this.documentos.pdfDeHistorialDeAbonos(tenantId, {
      clienteId: clienteId || undefined,
      desde,
      hasta,
    });
    // Se escribe directo: el interceptor de respuestas envolvería el PDF en JSON.
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      'inline; filename="historial-de-abonos.pdf"',
    );
    res.end(pdf);
  }

  @Post('clientes/:clientId/estado-de-cuenta')
  @ApiOperation({
    summary: 'Estado de cuenta en PDF, como enlace para mandar por WhatsApp',
  })
  estadoDeCuenta(
    @Param('clientId', ParseUUIDPipe) clientId: string,
    @TenantId() tenantId: string,
    // `?soloPendientes=1`: el de cobro, solo con lo que debe.
    @Query('soloPendientes') soloPendientes?: string,
  ) {
    return this.documentos.enlaceDeEstadoDeCuenta(clientId, tenantId, {
      soloPendientes: soloPendientes === '1' || soloPendientes === 'true',
    });
  }
}
