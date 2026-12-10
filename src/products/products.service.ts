import {
  perfilDelNegocio,
  tipoDeProductoPorDefecto,
} from '../tienda/perfil-del-negocio.js';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository, In, IsNull } from 'typeorm';
import { RecipeService } from './services/recipe.service.js';
import { BrandsService } from '../brands/brands.service.js';
import { SizesService } from '../catalogs/sizes.service.js';
import { ColorsService } from '../catalogs/colors.service.js';
import { ProductEssence } from './entities/product-essence.entity.js';
import { Product } from './entities/product.entity.js';
import { problemaDelPrecioMayorista } from './precio-mayorista-valido.js';
import { ProductVariant } from './entities/product-variant.entity.js';
import { StoreSettings } from '../storefront/entities/store-settings.entity.js';
import { Category } from '../categories/entities/category.entity.js';
import { Warehouse } from '../inventory/entities/warehouse.entity.js';
import { Stock } from '../inventory/entities/stock.entity.js';
import {
  StockUnit,
  StockUnitKind,
  StockUnitStatus,
} from '../inventory/entities/stock-unit.entity.js';
import { CreateProductDto } from './dto/create-product.dto.js';
import { UpdateProductDto } from './dto/update-product.dto.js';
import { retryOnUniqueViolation } from '../common/utils/db-errors.util.js';
import { type FiltrosDelMostrador } from './filtros-del-mostrador.js';
import {
  bodegasDelMostrador,
  repartirVitrinaYBodega,
} from '../inventory/exhibicion.js';
import { bodegaDelFrasco, categoriaDelFrasco } from './donde-va-el-frasco.js';
import { porQueNoSePublica } from '../storefront/se-vende-en-linea.js';

import {
  avisoDeVariantesConservadas,
  seQuedaAunqueNoVengaEnElFormulario,
} from './variante-en-uso.js';
import {
  apagaElRastreoConBultosVivos,
  porQueNoSePuedeApagar,
} from './apagar-el-rastreo.js';

@Injectable()
export class ProductsService {
  private readonly log = new Logger(ProductsService.name);

  constructor(
    @InjectRepository(Product)
    private readonly productRepository: Repository<Product>,
    @InjectRepository(ProductVariant)
    private readonly variantRepository: Repository<ProductVariant>,
    @InjectRepository(StoreSettings)
    private readonly storeSettingsRepo: Repository<StoreSettings>,
    @InjectRepository(Category)
    private readonly categoryRepository: Repository<Category>,
    @InjectRepository(Warehouse)
    private readonly warehouseRepository: Repository<Warehouse>,
    @InjectRepository(Stock)
    private readonly stockRepository: Repository<Stock>,
    @InjectRepository(StockUnit)
    private readonly stockUnitRepository: Repository<StockUnit>,
    @InjectRepository(ProductEssence)
    private readonly essenceRepository: Repository<ProductEssence>,
    private readonly recipeService: RecipeService,
    private readonly brandsService: BrandsService,
    private readonly sizesService: SizesService,
    private readonly colorsService: ColorsService,
    private readonly dataSource: DataSource,
  ) {}

  // Crea un "Frasco {nombre}" en la categoría Frascos, con una variante y
  // stock 0 en la bodega FRASCOS, y lo vincula a la loción. Devuelve el
  // variantId del frasco (o null si no existe la categoría Frascos).
  private async createFrascoForProduct(
    locion: Product,
    tenantId: string,
  ): Promise<string | null> {
    // Cuál es «la categoría de frascos» lo decide `donde-va-el-frasco.ts`:
    // primero por tipo, y por nombre solo como último recurso. Antes era
    // `LOWER(name) = 'frascos'` y la tienda que la llamara «Envases» se
    // quedaba sin frascos automáticos **sin que nadie se enterara**.
    const categorias = await this.categoryRepository.find({
      where: { tenantId },
    });
    const frascosCat = categoriaDelFrasco(categorias);
    if (!frascosCat) {
      this.log.warn(
        `No hay categoría de frascos en el tenant ${tenantId}: «${locion.name}» se creó sin su frasco.`,
      );
      return null;
    }

    const name = `Frasco ${locion.name}`;
    const skuPrefix = await this.ensureUniqueSkuPrefix(
      this.generateSkuPrefix(name),
      tenantId,
    );
    const slug = await this.ensureUniqueSlug(this.generateSlug(name), tenantId);

    const frasco = this.productRepository.create({
      name,
      skuPrefix,
      slug,
      basePrice: 0,
      costPrice: 0,
      gender: locion.gender,
      categoryId: frascosCat.id,
      taxRate: 0,
      // El frasco hereda la foto de la loción relacionada (se mantiene
      // sincronizada en update()).
      imageUrl: locion.imageUrl ?? locion.imageUrls?.[0] ?? undefined,
      imageUrls: locion.imageUrls ?? [],
      description: '[auto-frasco]',
      tenantId,
    });
    const savedFrasco = await this.productRepository.save(frasco);

    const savedVariant = await this.createVariantFor(
      savedFrasco,
      { size: 'Única', color: 'Único' },
      tenantId,
    );

    // Stock 0 en la bodega de frascos, si la hay. Acá el nombre es todo lo
    // que existe: una bodega es un sitio y no tiene tipo.
    const bodegas = await this.warehouseRepository.find({
      where: { tenantId },
    });
    const frascosWh = bodegaDelFrasco(bodegas);
    if (frascosWh) {
      const filaEnCero = this.stockRepository.create({
        variantId: savedVariant.id,
        warehouseId: frascosWh.id,
        quantity: 0,
        minStock: 0,
        tenantId,
      });
      await this.stockRepository.save(filaEnCero); // ledger-exento: nace en cero
    }

    return savedVariant.id;
  }

  // Cuando el tenant tiene la gestión automática de frascos activada,
  // cada loción tiene un "Frasco {nombre}" vinculado cuyo nombre se
  // sincroniza con el de la loción. Desactivado para el resto de tenants.
  /**
   * El tipo de producto que se busca cuando el POS no pidió uno: en una
   * perfumería, solo el terminado (ver `perfil-del-negocio.ts`). Las pestañas
   * de Frascos y Esencias piden el suyo y lo reciben.
   */
  private async tipoPorDefecto(
    tenantId: string,
    pedido?: string,
  ): Promise<string | undefined> {
    // «TODOS» también pasa por la regla: ahí se vuelve «sin filtro».
    if (pedido && pedido !== 'TODOS') return pedido;
    const s = await this.storeSettingsRepo.findOne({ where: { tenantId } });
    return tipoDeProductoPorDefecto(perfilDelNegocio(s), pedido);
  }

  private async isFrascoAutoManaged(tenantId: string): Promise<boolean> {
    const s = await this.storeSettingsRepo.findOne({ where: { tenantId } });
    return !!s?.frascoAutoManaged;
  }

  private async isEssenceAutoManaged(tenantId: string): Promise<boolean> {
    const s = await this.storeSettingsRepo.findOne({ where: { tenantId } });
    return !!s?.essenceAutoManaged;
  }

  // Crea una "Esencia {nombre}" en la categoría Esencias (tipo ESSENCE), con
  // una variante y stock 0 en la bodega ESENCIAS (si existe), y la vincula a la
  // loción en la receta con 0 gramos (sin definir aún). El objetivo es que la
  // esencia quede disponible para buscarla al registrar compras; los gramos por
  // unidad se definen después desde la receta del producto. Devuelve el
  // variantId de la esencia (o null si no existe la categoría Esencias).
  private async createEssenceForProduct(
    locion: Product,
    tenantId: string,
  ): Promise<string | null> {
    const essenceCat = await this.categoryRepository
      .createQueryBuilder('c')
      .where('c.tenant_id = :tenantId', { tenantId })
      .andWhere("(c.type = 'ESSENCE' OR LOWER(c.name) = :n)", { n: 'esencias' })
      .getOne();
    if (!essenceCat) return null;

    const name = `Esencia ${locion.name}`;
    const skuPrefix = await this.ensureUniqueSkuPrefix(
      this.generateSkuPrefix(name),
      tenantId,
    );
    const slug = await this.ensureUniqueSlug(this.generateSlug(name), tenantId);

    const essence = this.productRepository.create({
      name,
      skuPrefix,
      slug,
      basePrice: 0,
      costPrice: 0,
      gender: locion.gender,
      categoryId: essenceCat.id,
      taxRate: 0,
      description: '[auto-esencia]',
      tenantId,
    });
    const savedEssence = await this.productRepository.save(essence);

    const savedVariant = await this.createVariantFor(
      savedEssence,
      { size: 'Única', color: 'Único' },
      tenantId,
    );

    // Stock 0 en bodega ESENCIAS (si existe)
    const essenceWh = await this.warehouseRepository
      .createQueryBuilder('w')
      .where('w.tenant_id = :tenantId', { tenantId })
      .andWhere('LOWER(w.name) = :n', { n: 'esencias' })
      .getOne();
    if (essenceWh) {
      const filaEnCero = this.stockRepository.create({
        variantId: savedVariant.id,
        warehouseId: essenceWh.id,
        quantity: 0,
        minStock: 0,
        tenantId,
      });
      await this.stockRepository.save(filaEnCero); // ledger-exento: nace en cero
    }

    // Vincular a la receta de la loción con 0 gramos (sin definir aún).
    await this.essenceRepository.save(
      this.essenceRepository.create({
        productId: locion.id,
        essenceVariantId: savedVariant.id,
        gramsPerUnit: 0,
        tenantId,
      }),
    );

    return savedVariant.id;
  }

  private generateSkuPrefix(name: string): string {
    const prefix = name
      .toUpperCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 6);
    // Un nombre sin letras ni n\u00fameros (p.ej. "\u2605\u2605\u2605") dejar\u00eda el prefijo vac\u00edo y
    // todos esos productos chocar\u00edan entre s\u00ed.
    return prefix || 'PROD';
  }

  /**
   * Devuelve un skuPrefix libre dentro del tenant. Es obligatorio porque
   * `generateSkuPrefix` trunca a 6 caracteres: en perfumer\u00eda todos los nombres
   * "Esencia X" producen el mismo prefijo "ESENCI", as\u00ed que las colisiones son
   * la norma, no la excepci\u00f3n. Resuelve en una sola consulta (trae los prefijos
   * ya usados que empiezan por la base) y busca el primer sufijo libre.
   */
  private async ensureUniqueSkuPrefix(
    base: string,
    tenantId: string,
    excludeId?: string,
  ): Promise<string> {
    const qb = this.productRepository
      .createQueryBuilder('p')
      .select('p.skuPrefix', 'prefix')
      .where('p.tenantId = :tenantId', { tenantId })
      // `base` solo contiene [A-Z0-9], as\u00ed que no necesita escape para LIKE.
      .andWhere('p.skuPrefix LIKE :like', { like: `${base}%` });
    if (excludeId) qb.andWhere('p.id != :excludeId', { excludeId });

    const rows = await qb.getRawMany<{ prefix: string }>();
    const taken = new Set(rows.map((r) => r.prefix));

    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base}${n}`)) n++;
    return `${base}${n}`;
  }

  private generateSku(prefix: string, size?: string, color?: string): string {
    const parts = [prefix];
    if (size)
      parts.push(
        size
          .toUpperCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^A-Z0-9]/g, ''),
      );
    if (color)
      parts.push(
        color
          .toUpperCase()
          .normalize('NFD')
          .replace(/[\u0300-\u036f]/g, '')
          .replace(/[^A-Z0-9]/g, '')
          .slice(0, 3),
      );
    if (parts.length === 1) parts.push(this.generateBarcode().slice(-4));
    return parts.join('-');
  }

  private async ensureUniqueSku(
    baseSku: string,
    tenantId: string,
  ): Promise<string> {
    // Una sola consulta con los SKU ya usados que arrancan por la base: con
    // productos de muchas variantes, el bucle de un SELECT por candidato se
    // volvía cientos de consultas por guardado.
    const rows = await this.variantRepository
      .createQueryBuilder('v')
      .select('v.sku', 'sku')
      .where('v.tenantId = :tenantId', { tenantId })
      .andWhere('v.sku LIKE :like', { like: `${baseSku}%` })
      .getRawMany<{ sku: string }>();
    const taken = new Set(rows.map((r) => r.sku));

    if (!taken.has(baseSku)) return baseSku;
    let counter = 2;
    while (taken.has(`${baseSku}-${counter}`)) counter++;
    return `${baseSku}-${counter}`;
  }

  /**
   * La variante de un producto para esa talla y color, **creándola si falta**.
   *
   * Existe por una razón concreta del mostrador: las tallas de una caja no se
   * saben hasta que se abre. La caja llega rotulada «x24» y adentro puede venir
   * cualquier surtido; el dueño lo dice con la caja enfrente. Exigir que las
   * tallas ya existieran en el catálogo del producto dejaba el trabajo en un
   * callejón —«créalas primero desde Productos»— justo en el momento en que se
   * está descubriendo cuáles son.
   *
   * La talla llega **del catálogo de la tienda**, no como texto libre: lo que
   * se crea es la variante que faltaba, no una talla inventada.
   */
  async asegurarVariante(
    productId: string,
    datos: { size?: string | null; color?: string | null },
    tenantId: string,
  ): Promise<ProductVariant> {
    const product = await this.productRepository.findOne({
      where: { id: productId, tenantId },
    });
    if (!product) throw new NotFoundException('Producto no encontrado');

    const [sizeEntity, colorEntity] = await Promise.all([
      this.sizesService.ensure(datos.size ?? undefined, tenantId),
      this.colorsService.ensure(datos.color ?? undefined, tenantId),
    ]);

    const existente = await this.variantRepository.findOne({
      where: {
        productId,
        tenantId,
        sizeId: sizeEntity?.id ?? IsNull(),
        colorId: colorEntity?.id ?? IsNull(),
      },
      order: { createdAt: 'ASC' },
    });
    if (existente) {
      // Una variante desactivada vuelve: la mercancía llegó, existe.
      if (!existente.isActive) {
        existente.isActive = true;
        await this.variantRepository.save(existente);
      }
      return existente;
    }

    return this.createVariantFor(
      product,
      { size: sizeEntity?.name, color: colorEntity?.name },
      tenantId,
    );
  }

  // El código de barras se genera con timestamp + aleatorio: dos variantes
  // creadas en el mismo milisegundo pueden chocar contra el índice único.
  private async ensureUniqueBarcode(tenantId: string): Promise<string> {
    for (let i = 0; i < 10; i++) {
      const barcode = this.generateBarcode();
      const exists = await this.variantRepository.findOne({
        where: { barcode, tenantId },
      });
      if (!exists) return barcode;
    }
    // Fallback prácticamente imposible de alcanzar; añade entropía extra.
    return `${this.generateBarcode()}${Math.floor(Math.random() * 1000)}`;
  }

  // Crea una variante resolviendo SKU y código de barras libres. El retry cubre
  // la carrera entre el cálculo y el INSERT (dos guardados simultáneos).
  private async createVariantFor(
    product: Pick<Product, 'id' | 'skuPrefix'>,
    v: { size?: string; color?: string; priceOverride?: number | null },
    tenantId: string,
  ): Promise<ProductVariant> {
    // La talla y el color se resuelven contra el catálogo (creándolos si aún no
    // existen) para que la variante quede con su FK. Es el único punto por el
    // que la aplicación crea variantes, así que aquí se garantiza que no vuelva
    // a aparecer talla/color "sueltos" fuera del catálogo.
    const [sizeEntity, colorEntity] = await Promise.all([
      this.sizesService.ensure(v.size, tenantId),
      this.colorsService.ensure(v.color, tenantId),
    ]);

    return retryOnUniqueViolation(async () => {
      const sku = await this.ensureUniqueSku(
        this.generateSku(product.skuPrefix, v.size, v.color),
        tenantId,
      );
      const variant = this.variantRepository.create({
        productId: product.id,
        sku,
        sizeId: sizeEntity?.id ?? null,
        colorId: colorEntity?.id ?? null,
        // Texto para la respuesta inmediata: @AfterLoad solo corre al leer.
        size: sizeEntity?.name ?? '',
        color: colorEntity?.name ?? '',
        barcode: await this.ensureUniqueBarcode(tenantId),
        priceOverride: v.priceOverride || null,
        tenantId,
      });
      return this.variantRepository.save(variant);
    });
  }

  private generateBarcode(): string {
    const timestamp = Date.now().toString().slice(-8);
    const random = Math.floor(Math.random() * 10000)
      .toString()
      .padStart(4, '0');
    return `78${timestamp}${random}`;
  }

  generateSlug(name: string): string {
    return name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }

  private async ensureUniqueSlug(
    slug: string,
    tenantId: string,
    excludeId?: string,
  ): Promise<string> {
    let candidate = slug;
    let counter = 2;
    while (true) {
      const existing = await this.productRepository.findOne({
        where: { slug: candidate, tenantId },
      });
      if (!existing || (excludeId && existing.id === excludeId)) {
        return candidate;
      }
      candidate = `${slug}-${counter}`;
      counter++;
    }
  }

  async create(dto: CreateProductDto, tenantId: string): Promise<Product> {
    if (dto.categoryId) {
      const category = await this.categoryRepository.findOne({
        where: { id: dto.categoryId, tenantId },
      });
      if (!category) {
        throw new NotFoundException('La categoría seleccionada no existe');
      }
    }
    if (dto.frascoVariantId) {
      const frascoVariant = await this.variantRepository.findOne({
        where: { id: dto.frascoVariantId, tenantId },
      });
      if (!frascoVariant) {
        throw new NotFoundException('El frasco seleccionado no existe');
      }
    }

    // El prefijo y el slug se calculan a partir del estado actual de la tabla,
    // así que dos creaciones simultáneas pueden elegir el mismo valor. El retry
    // recalcula ambos con el estado ya actualizado en vez de devolver un 500.
    const saved = await retryOnUniqueViolation(async () => {
      const skuPrefix = await this.ensureUniqueSkuPrefix(
        this.generateSkuPrefix(dto.name),
        tenantId,
      );
      const slug = await this.ensureUniqueSlug(
        this.generateSlug(dto.name),
        tenantId,
      );

      const problema = problemaDelPrecioMayorista({
        nuevo: dto.wholesalePrice,
        anterior: null,
        costo: dto.costPrice,
      });
      if (problema) throw new BadRequestException(problema);

      const product = this.productRepository.create({
        name: dto.name,
        displayName: dto.displayName,
        skuPrefix,
        slug,
        description: dto.description,
        basePrice: dto.basePrice,
        costPrice: dto.costPrice ?? 0,
        wholesalePrice: dto.wholesalePrice ?? null,
        minimumSalePrice: dto.minimumSalePrice ?? null,
        fixedPrice: dto.fixedPrice ?? false,
        gender: dto.gender,
        categoryId: dto.categoryId,
        brand: dto.brand?.trim() || undefined,
        lote: dto.lote?.trim() || undefined,
        frascoVariantId: dto.frascoVariantId ?? null,
        taxRate: dto.taxRate ?? 19,
        imageUrl: dto.imageUrl || dto.imageUrls?.[0],
        imageUrls: dto.imageUrls ?? [],
        videoUrl: dto.videoUrl,
        // `null` = lo que diga la tienda, y sigue diciéndolo si más adelante
        // cambia de opinión. Antes acá se copiaba el ajuste de la tienda al
        // producto, así que uno creado con el interruptor apagado se quedaba
        // sin etiquetas para siempre aunque después se encendiera.
        unitTracking: dto.unitTracking ?? null,
        tenantId,
      });

      return this.productRepository.save(product);
    });

    await this.brandsService.ensure(dto.brand, tenantId);

    // Create variants
    if (dto.variants && dto.variants.length > 0) {
      for (const v of dto.variants) {
        await this.createVariantFor(saved, v, tenantId);
      }
    }

    // Auto-crear frasco vinculado (perfumería): opt-in por producto y
    // gated por el flag del tenant.
    if (
      dto.autoCreateFrasco &&
      !dto.frascoVariantId &&
      (await this.isFrascoAutoManaged(tenantId))
    ) {
      const frascoVariantId = await this.createFrascoForProduct(
        saved,
        tenantId,
      );
      if (frascoVariantId) {
        saved.frascoVariantId = frascoVariantId;
        await this.productRepository.save(saved);
      }
    }

    // Receta de esencias (perfumería): muchos-a-muchos con gramos por unidad.
    if (dto.essences) {
      await this.recipeService.replaceRecipe(
        this.dataSource.manager,
        saved.id,
        tenantId,
        dto.essences,
      );
    }
    // Relación inversa (esencia → productos que la usan).
    if (dto.usedInProducts) {
      await this.recipeService.replaceUsedIn(
        this.dataSource.manager,
        saved.id,
        tenantId,
        dto.usedInProducts,
      );
    }

    // Auto-crear esencia vinculada (perfumería): opt-in por producto y gated
    // por el flag del tenant. Se ejecuta después de la receta manual para no
    // pisarla (createEssenceForProduct hace append, no replace).
    if (dto.autoCreateEssence && (await this.isEssenceAutoManaged(tenantId))) {
      await this.createEssenceForProduct(saved, tenantId);
    }

    return this.findOne(saved.id, tenantId);
  }

  async findAll(tenantId: string): Promise<Product[]> {
    return this.productRepository.find({
      where: { tenantId },
      relations: ['category', 'variants'],
      order: { createdAt: 'DESC' },
    });
  }

  /**
   * Listado paginado + filtrado en el servidor (para la tabla de productos).
   * Evita traer TODO el catálogo (payload de cientos de KB) en cada carga.
   * `find` con take/skip pagina bien aunque haya relaciones one-to-many
   * (TypeORM no cae en el bug del LIMIT sobre el JOIN).
   */
  async findPaginated(
    tenantId: string,
    opts: {
      page?: number;
      limit?: number;
      search?: string;
      categoryIds?: string[];
      gender?: string;
      type?: string;
      /** Marcas exactas; vacío es «todas». */
      brands?: string[];
      minPrice?: number;
      maxPrice?: number;
      /** Solo lo que tiene existencias en alguna bodega. */
      inStock?: boolean;
      /**
       * Mirar el inventario de **una sola bodega**.
       *
       * Cruza con los demás filtros —«lociones que hay en la bodega del
       * centro»— y cambia lo que significa la columna de stock: pasa de «todo
       * lo que hay» a «lo que hay ahí». Sin esto, filtrar por bodega enseñaba
       * la lista correcta con los totales de toda la tienda al lado.
       */
      warehouseId?: string;
      sort?: string;
    },
  ): Promise<{
    data: Product[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const page = Math.max(1, opts.page || 1);
    const limit = Math.min(200, Math.max(1, opts.limit || 30));

    // Paso 1: IDs de la página aplicando TODOS los filtros en el servidor.
    // leftJoin (no select) a category para poder filtrar por su `type` sin
    // multiplicar filas (es many-to-one). Así take/skip pagina productos bien.
    const qb = this.productRepository
      .createQueryBuilder('p')
      .leftJoin('p.category', 'c')
      .where('p.tenantId = :tenantId', { tenantId });

    if (opts.categoryIds && opts.categoryIds.length) {
      qb.andWhere('p.categoryId IN (:...categoryIds)', {
        categoryIds: opts.categoryIds,
      });
    }
    if (opts.gender) {
      qb.andWhere('p.gender = :gender', { gender: opts.gender });
    }
    if (opts.type) {
      // type de la categoría (STANDARD/ESSENCE/FRASCO); null => STANDARD.
      qb.andWhere("COALESCE(c.type, 'STANDARD') = :type", { type: opts.type });
    }
    if (opts.search && opts.search.trim()) {
      qb.andWhere(
        '(p.name ILIKE :q OR p.skuPrefix ILIKE :q OR p.brand ILIKE :q)',
        { q: `%${opts.search.trim()}%` },
      );
    }

    // Con bodega elegida, el inventario del producto es el de esa bodega: es
    // lo que se ordena, lo que se filtra y lo que la pantalla enseña.
    const soloEsaBodega = opts.warehouseId
      ? 'AND stock_sort.warehouse_id = :warehouseId'
      : '';
    const stockQuantitySql = `(
      SELECT COALESCE(SUM(stock_sort.quantity), 0)
      FROM stock stock_sort
      INNER JOIN product_variants variant_sort
        ON variant_sort.id = stock_sort.variant_id
      WHERE variant_sort.product_id = p.id
        AND stock_sort.tenant_id = :tenantId
        ${soloEsaBodega}
    )`;
    if (opts.warehouseId) {
      qb.setParameter('warehouseId', opts.warehouseId);
      // Elegir una bodega es preguntar **qué hay ahí**, no «el catálogo entero
      // con otros números al lado». Al principio solo cambiaba el conteo y la
      // lista seguía completa: se leía como si el filtro no hiciera nada.
      //
      // Se deja pasar el saldo negativo a propósito: un frasco en -17 está en
      // esa bodega —debiendo— y esconderlo es esconder el problema. Para ver
      // solo lo que se puede vender está «solo con stock».
      qb.andWhere(`${stockQuantitySql} <> 0`);
    }
    qb.addSelect(stockQuantitySql, 'inventory_quantity');

    // Marca, precio y existencias: filtran **acá**, no en la pantalla.
    //
    // Antes se refinaba la página ya cargada, así que filtrar por una marca
    // enseñaba sus productos **de esos treinta** y el pie seguía diciendo
    // «500 productos». Con un catálogo de verdad eso se lee como que el filtro
    // no funciona —y en la práctica no funcionaba.
    if (opts.brands && opts.brands.length) {
      qb.andWhere('p.brand IN (:...brands)', { brands: opts.brands });
    }
    if (opts.minPrice != null) {
      qb.andWhere('p.basePrice >= :minPrice', { minPrice: opts.minPrice });
    }
    if (opts.maxPrice != null) {
      qb.andWhere('p.basePrice <= :maxPrice', { maxPrice: opts.maxPrice });
    }
    if (opts.inStock) {
      qb.andWhere(`${stockQuantitySql} > 0`);
    }
    switch (opts.sort) {
      case 'stock-asc':
        qb.orderBy('inventory_quantity', 'ASC');
        break;
      case 'name-asc':
        qb.orderBy('p.name', 'ASC');
        break;
      case 'name-desc':
        qb.orderBy('p.name', 'DESC');
        break;
      case 'stock-desc':
      default:
        qb.orderBy('inventory_quantity', 'DESC');
        break;
    }
    qb.addOrderBy('p.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [rows, total] = await qb.getManyAndCount();

    // Paso 2: cargar esos productos CON relaciones (category, variants),
    // preservando el orden de la página.
    const ids = rows.map((r) => r.id);
    let data: Product[] = [];
    if (ids.length) {
      const withRel = await this.productRepository.find({
        where: { id: In(ids) },
        relations: ['category', 'variants'],
      });
      const byId = new Map(withRel.map((p) => [p.id, p]));
      data = ids.map((id) => byId.get(id)!).filter(Boolean);
    }

    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async findOne(id: string, tenantId: string): Promise<Product> {
    const product = await this.productRepository.findOne({
      where: { id, tenantId },
      relations: ['category', 'variants'],
    });
    if (!product) {
      throw new NotFoundException('Producto no encontrado');
    }
    return product;
  }

  async update(
    id: string,
    dto: UpdateProductDto,
    tenantId: string,
  ): Promise<Product> {
    const product = await this.findOne(id, tenantId);

    if (dto.name !== undefined) {
      product.name = dto.name;
      // Regenerate slug when name changes
      product.slug = await this.ensureUniqueSlug(
        this.generateSlug(dto.name),
        tenantId,
        id,
      );
    }
    if (dto.description !== undefined) product.description = dto.description;
    if (dto.basePrice !== undefined) product.basePrice = dto.basePrice;
    if (dto.costPrice !== undefined) product.costPrice = dto.costPrice;
    if (dto.wholesalePrice !== undefined) {
      // El costo que manda es el que va a quedar, no el que había.
      const problema = problemaDelPrecioMayorista({
        nuevo: dto.wholesalePrice,
        anterior: product.wholesalePrice,
        costo: dto.costPrice ?? product.costPrice,
      });
      if (problema) throw new BadRequestException(problema);
      product.wholesalePrice = dto.wholesalePrice ?? null;
    }
    if (dto.minimumSalePrice !== undefined)
      product.minimumSalePrice = dto.minimumSalePrice ?? null;
    if (dto.fixedPrice !== undefined) product.fixedPrice = !!dto.fixedPrice;
    // Cero y vacío no son lo mismo: cero es «esta referencia no se exhibe».
    if (dto.exhibicionObjetivo !== undefined)
      product.exhibicionObjetivo = dto.exhibicionObjetivo ?? null;
    if (dto.gender !== undefined) product.gender = dto.gender;
    if (dto.categoryId !== undefined)
      product.categoryId = dto.categoryId as string;
    if (dto.brand !== undefined) {
      product.brand = dto.brand?.trim() || (null as never);
      await this.brandsService.ensure(dto.brand, tenantId);
    }
    if (dto.lote !== undefined)
      product.lote = dto.lote?.trim() || (null as never);
    if (dto.frascoVariantId !== undefined)
      product.frascoVariantId = dto.frascoVariantId || null;
    if (dto.manoDeObra !== undefined) product.manoDeObra = dto.manoDeObra;
    if (dto.status !== undefined) product.status = dto.status;
    if (dto.taxRate !== undefined) product.taxRate = dto.taxRate;
    if (dto.displayName !== undefined) product.displayName = dto.displayName;
    if (dto.imageUrl !== undefined) product.imageUrl = dto.imageUrl;
    if (dto.imageUrls !== undefined) product.imageUrls = dto.imageUrls;
    if (dto.videoUrl !== undefined) product.videoUrl = dto.videoUrl;
    // Apagar el manejo por cajas con cajas vivas encima deja sus etiquetas sin
    // efecto y descuadra el inventario. Y casi nunca es intencional: la
    // pantalla podía mandarlo apagado sin que nadie tocara el interruptor.
    // Ver `apagar-el-rastreo.ts`.
    if (dto.unitTracking !== undefined) {
      const [conteo] = (await this.variantRepository.query(
        `SELECT COUNT(*)::int AS vivos FROM stock_units
          WHERE product_id = $1 AND status = 'IN_STOCK'`,
        [id],
      )) as { vivos: number }[];
      if (
        apagaElRastreoConBultosVivos({
          actual: product.unitTracking ?? null,
          pedido: dto.unitTracking,
          bultosVivos: conteo?.vivos ?? 0,
        })
      ) {
        throw new BadRequestException(
          porQueNoSePuedeApagar(conteo?.vivos ?? 0),
        );
      }
      product.unitTracking = dto.unitTracking;
    }
    if (dto.isPublished !== undefined) {
      if (dto.isPublished) this.exigirQueSeVendaEnLinea(product);
      product.isPublished = dto.isPublished;
      product.publishedAt = dto.isPublished ? new Date() : null!;
    }
    // Override manual de punta: null vuelve al criterio automático.
    if (dto.isLeftover !== undefined) product.isLeftover = dto.isLeftover;

    await this.productRepository.save(product);

    // Sincronía con el frasco vinculado (solo tenants con auto-gestión): si
    // cambió el nombre, renombrar el frasco a "Frasco {nombre}"; si cambió la
    // foto, replicarla en el frasco.
    const nameChanged = dto.name !== undefined;
    const imageChanged =
      dto.imageUrl !== undefined || dto.imageUrls !== undefined;
    if (
      (nameChanged || imageChanged) &&
      product.frascoVariantId &&
      (await this.isFrascoAutoManaged(tenantId))
    ) {
      const frascoVariant = await this.variantRepository.findOne({
        where: { id: product.frascoVariantId, tenantId },
      });
      if (frascoVariant) {
        const frasco = await this.productRepository.findOne({
          where: { id: frascoVariant.productId, tenantId },
        });
        if (frasco) {
          let dirty = false;
          if (nameChanged) {
            const newName = `Frasco ${product.name}`;
            if (frasco.name !== newName) {
              frasco.name = newName;
              frasco.slug = await this.ensureUniqueSlug(
                this.generateSlug(newName),
                tenantId,
                frasco.id,
              );
              dirty = true;
            }
          }
          if (imageChanged) {
            frasco.imageUrls = product.imageUrls ?? [];
            frasco.imageUrl =
              product.imageUrls?.[0] ?? product.imageUrl ?? null!;
            dirty = true;
          }
          if (dirty) await this.productRepository.save(frasco);
        }
      }
    }

    // Handle variants update
    if (dto.variants) {
      const incomingIds = new Set(
        dto.variants.filter((v) => v.id).map((v) => v.id!),
      );

      // Las variantes que el formulario no trajo.
      //
      // Antes se borraban sin más, y si no se podían borrar —porque tenían
      // ventas— se **desactivaban en silencio**. Una variante desactivada no se
      // puede vender: el punto de venta contesta «este producto no está activo»
      // con las cajas ahí, en la bodega, con su código impreso. Pasó de verdad:
      // una edición se llevó por delante una talla con tres cajas y 49 pares.
      //
      // La mercancía manda sobre el formulario. Ver `variante-en-uso.ts`.
      const existingVariants = await this.variantRepository.find({
        where: { productId: id },
      });
      const conservadas: string[] = [];
      for (const ev of existingVariants) {
        if (incomingIds.has(ev.id)) continue;

        const [uso] = (await this.variantRepository.query(
          `SELECT
             COALESCE((SELECT SUM(st.quantity) FROM stock st
                        WHERE st.variant_id = $1), 0)::int AS existencias,
             COALESCE((SELECT COUNT(*) FROM stock_units su
                        WHERE su.variant_id = $1
                          AND su.status = 'IN_STOCK'), 0)::int AS "bultosVivos"`,
          [ev.id],
        )) as { existencias: number; bultosVivos: number }[];

        if (seQuedaAunqueNoVengaEnElFormulario(uso)) {
          conservadas.push(ev.sku);
          continue;
        }

        try {
          await this.variantRepository.remove(ev);
        } catch (err: any) {
          if (err?.code === '23503') {
            // Tiene historia (ventas, compras) pero no mercancía: se archiva.
            ev.isActive = false;
            await this.variantRepository.save(ev);
          } else {
            throw err;
          }
        }
      }
      if (conservadas.length) {
        // Que se entere quien guardó, no el cajero media hora después.
        this.log.warn(
          `Producto ${id}: ${avisoDeVariantesConservadas(conservadas)}`,
        );
      }

      for (const v of dto.variants) {
        if (v.id) {
          const existing = await this.variantRepository.findOne({
            where: { id: v.id, productId: id },
          });
          if (existing) {
            // Al cambiar talla/color hay que reapuntar la FK, no solo el texto:
            // si no, la variante quedaría vinculada al valor anterior.
            if (v.size !== undefined) {
              const size = await this.sizesService.ensure(v.size, tenantId);
              existing.sizeId = size?.id ?? null;
              existing.size = size?.name ?? '';
            }
            if (v.color !== undefined) {
              const color = await this.colorsService.ensure(v.color, tenantId);
              existing.colorId = color?.id ?? null;
              existing.color = color?.name ?? '';
            }
            if (v.priceOverride !== undefined)
              existing.priceOverride = v.priceOverride;
            if (v.isActive !== undefined) existing.isActive = v.isActive;
            if (v.size || v.color) {
              const baseSku = this.generateSku(
                product.skuPrefix,
                v.size || existing.sizeName,
                v.color || existing.colorName,
              );
              if (baseSku !== existing.sku) {
                existing.sku = await this.ensureUniqueSku(baseSku, tenantId);
              }
            }
            await this.variantRepository.save(existing);
          }
        } else {
          await this.createVariantFor(product, v, tenantId);
        }
      }
    }

    // Receta de esencias: si el payload la incluye, reemplaza la actual.
    if (dto.essences) {
      await this.recipeService.replaceRecipe(
        this.dataSource.manager,
        id,
        tenantId,
        dto.essences,
      );
    }
    // Relación inversa (esencia → productos que la usan).
    if (dto.usedInProducts) {
      await this.recipeService.replaceUsedIn(
        this.dataSource.manager,
        id,
        tenantId,
        dto.usedInProducts,
      );
    }

    return this.findOne(id, tenantId);
  }

  // Receta de esencias del producto (para el frontend).
  async getRecipe(id: string, tenantId: string): Promise<ProductEssence[]> {
    await this.findOne(id, tenantId); // valida existencia/tenant
    return this.recipeService.getRecipe(id, tenantId);
  }

  // Relación inversa: productos finales que usan esta esencia.
  async getUsedIn(
    id: string,
    tenantId: string,
  ): Promise<{ productId: string; gramsPerUnit: number }[]> {
    await this.findOne(id, tenantId);
    return this.recipeService.getUsedIn(id, tenantId);
  }

  async remove(id: string, tenantId: string): Promise<void> {
    const product = await this.findOne(id, tenantId);
    try {
      await this.productRepository.remove(product);
    } catch (error: any) {
      if (error?.code === '23503') {
        throw new ConflictException(
          'No se puede eliminar este producto porque tiene ventas, devoluciones u órdenes asociadas. Puedes desactivarlo en su lugar.',
        );
      }
      throw error;
    }
  }

  async publish(id: string, tenantId: string): Promise<Product> {
    const product = await this.findOne(id, tenantId);
    this.exigirQueSeVendaEnLinea(product);
    product.isPublished = true;
    product.publishedAt = new Date();
    await this.productRepository.save(product);
    return this.findOne(id, tenantId);
  }

  // Un frasco o una esencia publicados aparecen en el catálogo como «Frasco X
  // $0»: se rechaza al marcar el globo, no se arregla después.
  // Y sin precio tampoco: el ESTUCHE YARA *4 entró a un pedido en $0.
  private exigirQueSeVendaEnLinea(product: Product) {
    const motivo = porQueNoSePublica(
      product.category?.type,
      product.basePrice,
      (product.variants ?? []).map((v) => v.priceOverride),
    );
    if (motivo) throw new BadRequestException(motivo);
  }

  async unpublish(id: string, tenantId: string): Promise<Product> {
    const product = await this.findOne(id, tenantId);
    product.isPublished = false;
    product.publishedAt = null!;
    await this.productRepository.save(product);
    return this.findOne(id, tenantId);
  }

  async findVariant(
    variantId: string,
    tenantId: string,
  ): Promise<ProductVariant> {
    const variant = await this.variantRepository.findOne({
      where: { id: variantId },
      relations: ['product'],
    });
    if (!variant) {
      throw new NotFoundException('Variante no encontrada');
    }
    // Verify the variant's product belongs to this tenant
    if (variant.product.tenantId !== tenantId) {
      throw new NotFoundException('Variante no encontrada');
    }
    return variant;
  }

  async searchVariants(
    query: string,
    tenantId: string,
    opts?: {
      limit?: number;
      offset?: number;
      type?: string;
      sort?: string;
      warehouseId?: string;
      /** Solo variantes con existencias (> 0) en cualquier bodega de la tienda. */
      inStock?: boolean;
      /** Talla, marca y género: ver `filtros-del-mostrador.ts`. */
      filtros?: FiltrosDelMostrador;
    },
  ): Promise<ProductVariant[]> {
    opts = { ...opts, type: await this.tipoPorDefecto(tenantId, opts?.type) };
    // Límite configurable (para el catálogo del POS con "ver más"), con tope.
    const limit = Math.min(Math.max(Number(opts?.limit) || 20, 1), 200);
    const offset = Math.max(Number(opts?.offset) || 0, 0);

    const qb = this.variantRepository
      .createQueryBuilder('v')
      .leftJoinAndSelect('v.product', 'p')
      // La talla y el color van con **Select**, no solo con join.
      //
      // `size` y `color` no son columnas: los llena `@AfterLoad` leyendo
      // `sizeRef`/`colorRef`, y con `QueryBuilder` las relaciones marcadas
      // `eager` no se cargan solas. Sin esto el buscador devolvía `size: ''`
      // para **todas** las variantes, y cada pantalla que lo usa mostraba
      // «Única» donde decía 40: se vio pidiendo una talla a otra bodega, con
      // el SKU `BOTAAG-40-CAF` al lado desmintiéndolo.
      .leftJoinAndSelect('v.sizeRef', 'sz')
      .leftJoinAndSelect('v.colorRef', 'cl')
      .leftJoin('p.category', 'c')
      .where('v.is_active = true')
      .andWhere('p.status = :status', { status: 'ACTIVE' })
      .andWhere('p.tenant_id = :tenantId', { tenantId })
      // También por el **código físico** de una caja o un par
      // (`stock_units.barcode`): es el que está impreso en el sticker y el que
      // la pistola manda. Sin esto, Cesión, traslados y cualquier pantalla con
      // este buscador contestaban «no existe» al escanear una etiqueta: el
      // buscador miraba `product_variants.barcode`, que es otro código. Exacto
      // y no «contiene»: un código físico se escanea entero.
      .andWhere(
        `(v.sku ILIKE :q OR v.barcode ILIKE :q OR p.name ILIKE :q OR p.brand ILIKE :q
          OR EXISTS (SELECT 1 FROM stock_units su
                      WHERE su.tenant_id = :tenantId AND su.variant_id = v.id
                        AND su.barcode = :codigoFisico))`,
        { q: `%${query}%`, codigoFisico: query.trim() },
      );

    // Filtro por tipo de categoría (perfumería): STANDARD | ESSENCE | FRASCO.
    // "STANDARD" incluye productos sin categoría o con categoría sin tipo.
    if (opts?.type === 'STANDARD') {
      qb.andWhere("(c.type = 'STANDARD' OR c.type IS NULL)");
    } else if (opts?.type) {
      qb.andWhere('c.type = :type', { type: opts.type });
    }

    const stockQuantitySql = `(
      SELECT COALESCE(SUM(stock_sort.quantity), 0)
      FROM stock stock_sort
      WHERE stock_sort.variant_id = v.id
        AND stock_sort.tenant_id = :tenantId
        ${opts?.warehouseId ? 'AND stock_sort.warehouse_id = :sortWarehouseId' : ''}
    )`;
    if (opts?.warehouseId) {
      qb.setParameter('sortWarehouseId', opts.warehouseId);
    }
    // "Solo con stock": total en CUALQUIER bodega de la tienda (no solo la del
    // mostrador), para no ocultar lo que la venta sí puede tomar por cascada de
    // otra bodega. Deja fuera lo que está en cero en todas partes.
    if (opts?.inStock) {
      qb.andWhere(
        `(SELECT COALESCE(SUM(s_in.quantity),0) FROM stock s_in
            WHERE s_in.variant_id = v.id AND s_in.tenant_id = :tenantId) > 0`,
      );
    }
    // Los chips del mostrador filtran acá y no sobre la página cargada: ver
    // `filtros-del-mostrador.ts`.
    if (opts?.filtros?.tallas.length) {
      qb.andWhere('sz.name IN (:...tallas)', { tallas: opts.filtros.tallas });
    }
    if (opts?.filtros?.marcas.length) {
      qb.andWhere('TRIM(p.brand) IN (:...marcas)', {
        marcas: opts.filtros.marcas,
      });
    }
    if (opts?.filtros?.generos.length) {
      qb.andWhere('p.gender IN (:...generos)', {
        generos: opts.filtros.generos,
      });
    }
    qb.addSelect(stockQuantitySql, 'inventory_quantity');
    switch (opts?.sort) {
      case 'stock-asc':
        qb.orderBy('inventory_quantity', 'ASC');
        break;
      case 'name-desc':
        qb.orderBy('p.name', 'DESC');
        break;
      case 'name-asc':
        qb.orderBy('p.name', 'ASC');
        break;
      case 'stock-desc':
      default:
        qb.orderBy('inventory_quantity', 'DESC');
        break;
    }
    return qb.addOrderBy('v.id', 'ASC').limit(limit).offset(offset).getMany();
  }

  /**
   * Las opciones de los chips del mostrador: **todas** las tallas, marcas y
   * géneros que hay para vender, no las de la página cargada.
   *
   * Con «solo con stock», una talla cuenta si algún par de esa talla tiene
   * existencias en las bodegas visibles; una marca, si alguna referencia
   * suya las tiene. Las tallas salen en el orden del catálogo (36, 37, 38…).
   */
  async opcionesDeFiltroDelMostrador(
    tenantId: string,
    opts?: { warehouseId?: string; inStock?: boolean; type?: string },
  ): Promise<{ tallas: string[]; marcas: string[]; generos: string[] }> {
    opts = { ...opts, type: await this.tipoPorDefecto(tenantId, opts?.type) };
    let bodegasVisibles: string[] | undefined;
    if (opts?.warehouseId) {
      const bodegas = await this.warehouseRepository.find({
        where: { tenantId },
        select: ['id', 'isExhibition', 'exhibitionOfWarehouseId'],
      });
      bodegasVisibles = bodegasDelMostrador(opts.warehouseId, bodegas);
    }
    const conStock = opts?.inStock
      ? `AND (SELECT COALESCE(SUM(sq.quantity), 0) FROM stock sq
              WHERE sq.variant_id = v.id AND sq.tenant_id = :tenantId
              ${bodegasVisibles ? 'AND sq.warehouse_id IN (:...bodegas)' : ''}) > 0`
      : '';
    const tipo =
      opts?.type === 'STANDARD'
        ? "AND (c.type = 'STANDARD' OR c.type IS NULL)"
        : opts?.type
          ? 'AND c.type = :tipo'
          : '';
    const base = this.variantRepository
      .createQueryBuilder('v')
      .innerJoin('v.product', 'p')
      .leftJoin('p.category', 'c')
      .where('p.tenant_id = :tenantId', { tenantId })
      .andWhere("p.status = 'ACTIVE'")
      .andWhere('v.is_active = true')
      .andWhere(`1 = 1 ${conStock} ${tipo}`);
    if (bodegasVisibles) base.setParameter('bodegas', bodegasVisibles);
    if (opts?.type && opts.type !== 'STANDARD')
      base.setParameter('tipo', opts.type);

    const tallas = await base
      .clone()
      .innerJoin('v.sizeRef', 'sz')
      .select('sz.name', 'name')
      .addSelect('MIN(sz.sort_order)', 'orden')
      .groupBy('sz.name')
      .orderBy('orden', 'ASC')
      .addOrderBy('sz.name', 'ASC')
      .getRawMany<{ name: string }>();
    const marcas = await base
      .clone()
      .select('TRIM(p.brand)', 'name')
      .andWhere("TRIM(COALESCE(p.brand, '')) <> ''")
      .groupBy('TRIM(p.brand)')
      .orderBy('TRIM(p.brand)', 'ASC')
      .getRawMany<{ name: string }>();
    const generos = await base
      .clone()
      .select('p.gender', 'name')
      .groupBy('p.gender')
      .orderBy('p.gender', 'ASC')
      .getRawMany<{ name: string }>();
    return {
      tallas: tallas.map((t) => t.name),
      marcas: marcas.map((m) => m.name),
      generos: generos.map((g) => g.name).filter(Boolean),
    };
  }

  /**
   * Catálogo del POS paginado por PRODUCTO, no por variante.
   *
   * La búsqueda histórica devolvía una fila por talla/color. Además de repetir
   * tarjetas, el LIMIT podía cortar las variantes de una referencia entre dos
   * páginas. Aquí primero se pagina la referencia y después se cargan todas sus
   * variantes. También reconoce los códigos físicos de `stock_units` (cajas y
   * unidades), que antes solo funcionaban en el botón de escáner.
   */
  async searchPosCatalog(
    query: string,
    tenantId: string,
    opts?: {
      limit?: number;
      offset?: number;
      type?: string;
      sort?: string;
      warehouseId?: string;
      /** Solo productos con existencias (> 0) en las bodegas visibles. */
      inStock?: boolean;
      /** Talla, marca y género: ver `filtros-del-mostrador.ts`. */
      filtros?: FiltrosDelMostrador;
    },
  ): Promise<{
    data: {
      id: string;
      name: string;
      skuPrefix: string;
      basePrice: number;
      wholesalePrice: number | null;
      minimumSalePrice: number | null;
      /** El precio no se negocia: el POS no deja editarlo. */
      fixedPrice: boolean;
      taxRate: number;
      imageUrl: string | null;
      categoryId: string | null;
      gender: string;
      brand: string | null;
      totalStock: number;
      variants: {
        id: string;
        sku: string;
        size: string;
        color: string;
        barcode: string | null;
        priceOverride: number | null;
        availableStock: number;
        /** Pairs libres para vender por variante; no incluye cajas cerradas. */
        looseStock: number;
        /** Pairs que siguen dentro de cajas mixtas cerradas. */
        boxedStock: number;
        /**
         * De lo disponible, cuánto está en la vitrina.
         *
         * «Que me ponga la exhibición ahí como en otro colorcito.» Es el
         * número que decide en el mostrador: hay 4, pero 1 es la muestra.
         */
        exhibitionStock: number;
        stocks: { warehouseId: string; quantity: number }[];
      }[];
      /** Pairs físicos dentro de cajas cerradas, no asignados a una talla. */
      boxedStock: number;
      /** Lo mismo que en la variante, sumado por referencia. */
      exhibitionStock: number;
      closedBoxCount: number;
    }[];
    hasMore: boolean;
  }> {
    opts = { ...opts, type: await this.tipoPorDefecto(tenantId, opts?.type) };
    const limit = Math.min(Math.max(Number(opts?.limit) || 30, 1), 100);
    const offset = Math.max(Number(opts?.offset) || 0, 0);
    const cleanQuery = (query || '').trim();

    // Qué bodegas ve este mostrador. Antes se filtraba por la bodega donde se
    // cobra a secas, así que los pares de la vitrina no llegaban a la
    // pantalla —aunque la venta sí puede tomarlos, porque la cascada recorre
    // todas las bodegas de la tienda—: el vendedor veía «3 disponibles» donde
    // había 4, y la muestra no aparecía por ningún lado. La regla vive en
    // `exhibicion.ts`, probada aparte.
    const vitrinas = new Set<string>();
    let bodegasVisibles: string[] | undefined;
    if (opts?.warehouseId) {
      const bodegas = await this.warehouseRepository.find({
        where: { tenantId },
        select: ['id', 'isExhibition', 'exhibitionOfWarehouseId'],
      });
      for (const b of bodegas) if (b.isExhibition) vitrinas.add(b.id);
      bodegasVisibles = bodegasDelMostrador(opts.warehouseId, bodegas);
    }
    const filtroDeBodega = bodegasVisibles
      ? { warehouseId: In(bodegasVisibles) }
      : {};

    // El total se calcula en una subconsulta para no multiplicarlo por el JOIN
    // usado únicamente para buscar SKU/barcode de alguna variante.
    const stockQuantitySql = `(
      SELECT COALESCE(SUM(stock_sort.quantity), 0)
      FROM stock stock_sort
      INNER JOIN product_variants variant_sort
        ON variant_sort.id = stock_sort.variant_id
      WHERE variant_sort.product_id = p.id
        AND stock_sort.tenant_id = :tenantId
        ${bodegasVisibles ? 'AND stock_sort.warehouse_id IN (:...sortWarehouseIds)' : ''}
    )`;

    const qb = this.productRepository
      .createQueryBuilder('p')
      .innerJoin(
        'p.variants',
        'matched_variant',
        'matched_variant.is_active = true',
      )
      .leftJoin('p.category', 'category')
      .select('p.id', 'id')
      .addSelect('p.name', 'product_name')
      .addSelect(stockQuantitySql, 'inventory_quantity')
      .where('p.tenant_id = :tenantId', { tenantId })
      .andWhere('p.status = :status', { status: 'ACTIVE' })
      .distinct(true);

    if (bodegasVisibles) {
      qb.setParameter('sortWarehouseIds', bodegasVisibles);
    }
    if (opts?.type === 'STANDARD') {
      qb.andWhere("(category.type = 'STANDARD' OR category.type IS NULL)");
    } else if (opts?.type) {
      qb.andWhere('category.type = :type', { type: opts.type });
    }
    // Solo con stock: la misma subconsulta del total, ahora como filtro. Deja
    // fuera del mostrador los productos del catálogo que están en cero (lo que
    // molestaba: aparecían decenas de referencias sin existencias como si se
    // pudieran vender).
    if (opts?.inStock) {
      qb.andWhere(`${stockQuantitySql} > 0`);
    }
    // Los chips del mostrador filtran acá y no sobre la página cargada: ver
    // `filtros-del-mostrador.ts`. La talla se busca entre las variantes de la
    // referencia, y con «solo con stock» tiene que haber pares de **esa**
    // talla: una referencia con la 37 en cero no es una referencia con 37.
    if (opts?.filtros?.tallas.length) {
      qb.andWhere(
        `EXISTS (
          SELECT 1 FROM product_variants vt
          JOIN sizes st ON st.id = vt.size_id
          WHERE vt.product_id = p.id AND vt.is_active = true
            AND st.name IN (:...tallas)
            ${
              opts.inStock
                ? `AND (SELECT COALESCE(SUM(sq.quantity), 0) FROM stock sq
                       WHERE sq.variant_id = vt.id AND sq.tenant_id = :tenantId
                       ${bodegasVisibles ? 'AND sq.warehouse_id IN (:...sortWarehouseIds)' : ''}) > 0`
                : ''
            }
        )`,
        { tallas: opts.filtros.tallas },
      );
    }
    if (opts?.filtros?.marcas.length) {
      qb.andWhere('TRIM(p.brand) IN (:...marcas)', {
        marcas: opts.filtros.marcas,
      });
    }
    if (opts?.filtros?.generos.length) {
      qb.andWhere('p.gender IN (:...generos)', {
        generos: opts.filtros.generos,
      });
    }
    if (cleanQuery) {
      qb.andWhere(
        `(
          p.name ILIKE :query OR p.brand ILIKE :query OR
          p.sku_prefix ILIKE :query OR matched_variant.sku ILIKE :query OR
          matched_variant.barcode ILIKE :query OR EXISTS (
            SELECT 1 FROM stock_units physical_unit
            WHERE physical_unit.tenant_id = :tenantId
              AND physical_unit.product_id = p.id
              AND physical_unit.barcode ILIKE :query
          )
        )`,
        { query: `%${cleanQuery}%` },
      );
    }

    // Lo más vendido de los últimos 30 días: una sola agregación por
    // producto, unida a la consulta. Como subconsulta por fila se calculaba
    // una vez por cada producto del catálogo.
    if (opts?.sort === 'vendidos') {
      qb.leftJoin(
        `(SELECT pv_top.product_id AS product_id, SUM(si_top.quantity) AS vendidos
            FROM sale_items si_top
            INNER JOIN sales s_top ON s_top.id = si_top.sale_id
            INNER JOIN product_variants pv_top ON pv_top.id = si_top.variant_id
           WHERE s_top.tenant_id = :tenantId
             AND s_top.status = 'COMPLETED'
             AND s_top.created_at >= NOW() - INTERVAL '30 days'
           GROUP BY pv_top.product_id)`,
        'top',
        'top.product_id = p.id',
      ).addSelect('COALESCE(top.vendidos, 0)', 'vendidos_30d');
    }
    if (opts?.sort === 'recientes') {
      qb.addSelect('p.created_at', 'product_created_at');
    }

    switch (opts?.sort) {
      case 'vendidos':
        qb.orderBy('vendidos_30d', 'DESC').addOrderBy('inventory_quantity', 'DESC');
        break;
      case 'recientes':
        qb.orderBy('product_created_at', 'DESC');
        break;
      case 'stock-asc':
        qb.orderBy('inventory_quantity', 'ASC');
        break;
      case 'name-desc':
        qb.orderBy('product_name', 'DESC');
        break;
      case 'name-asc':
        qb.orderBy('product_name', 'ASC');
        break;
      case 'stock-desc':
      default:
        qb.orderBy('inventory_quantity', 'DESC');
        break;
    }
    const raw = await qb
      .addOrderBy('p.id', 'ASC')
      .limit(limit + 1)
      .offset(offset)
      .getRawMany<{ id: string; vendidos_30d?: string | number }>();
    const vendidosPorProducto = new Map(
      raw.map((row) => [row.id, Number(row.vendidos_30d) || 0]),
    );
    const pageIds = raw.slice(0, limit).map((row) => row.id);
    if (pageIds.length === 0) return { data: [], hasMore: false };

    const products = await this.productRepository.find({
      where: { id: In(pageIds), tenantId },
      relations: ['variants', 'variants.sizeRef', 'variants.colorRef'],
    });
    const productById = new Map(
      products.map((product) => [product.id, product]),
    );
    const variants = products.flatMap((product) =>
      (product.variants ?? []).filter((variant) => variant.isActive),
    );
    const variantIds = variants.map((variant) => variant.id);
    const stocks = variantIds.length
      ? await this.stockRepository.find({
          where: {
            tenantId,
            variantId: In(variantIds),
            ...filtroDeBodega,
          },
        })
      : [];
    const closedBoxes = variantIds.length
      ? await this.stockUnitRepository.find({
          where: {
            tenantId,
            variantId: In(variantIds),
            kind: StockUnitKind.BOX,
            status: StockUnitStatus.IN_STOCK,
            ...filtroDeBodega,
          },
        })
      : [];
    const boxedByKey = new Map<string, number>();
    for (const box of closedBoxes) {
      const key = `${box.variantId}|${box.warehouseId}`;
      boxedByKey.set(key, (boxedByKey.get(key) ?? 0) + Number(box.quantity));
    }
    const stockByVariant = new Map<
      string,
      { warehouseId: string; quantity: number }[]
    >();
    for (const stock of stocks) {
      const rows = stockByVariant.get(stock.variantId) ?? [];
      rows.push({ warehouseId: stock.warehouseId, quantity: stock.quantity });
      stockByVariant.set(stock.variantId, rows);
    }

    const data = pageIds.flatMap((productId) => {
      const product = productById.get(productId);
      if (!product) return [];
      const productVariants = (product.variants ?? [])
        .filter((variant) => variant.isActive)
        .map((variant) => {
          const variantStocks = stockByVariant.get(variant.id) ?? [];
          const sueltosPorBodega = variantStocks.map((stock) => ({
            ...stock,
            quantity: Math.max(
              0,
              stock.quantity -
                (boxedByKey.get(`${variant.id}|${stock.warehouseId}`) ?? 0),
            ),
          }));
          const boxedStock = variantStocks.reduce(
            (sum, stock) =>
              sum + (boxedByKey.get(`${variant.id}|${stock.warehouseId}`) ?? 0),
            0,
          );
          const totalStock = variantStocks.reduce(
            (sum, stock) => sum + stock.quantity,
            0,
          );
          return {
            id: variant.id,
            sku: variant.sku,
            size: variant.sizeName,
            color: variant.colorName,
            barcode: variant.barcode ?? null,
            priceOverride:
              variant.priceOverride === null
                ? null
                : Number(variant.priceOverride),
            availableStock: Math.max(0, totalStock - boxedStock),
            looseStock: Math.max(0, totalStock - boxedStock),
            boxedStock,
            // De lo disponible, cuánto es la muestra. Se cuenta sobre los
            // sueltos —una caja cerrada no está exhibida— con la regla de
            // `exhibicion.ts`.
            exhibitionStock: repartirVitrinaYBodega(sueltosPorBodega, (id) =>
              vitrinas.has(id),
            ).enVitrina,
            stocks: sueltosPorBodega,
          };
        });
      return [
        {
          id: product.id,
          name: product.name,
          skuPrefix: product.skuPrefix,
          basePrice: Number(product.basePrice),
          wholesalePrice:
            product.wholesalePrice === null
              ? null
              : Number(product.wholesalePrice),
          minimumSalePrice:
            product.minimumSalePrice === null
              ? null
              : Number(product.minimumSalePrice),
          fixedPrice: !!product.fixedPrice,
          taxRate: Number(product.taxRate),
          imageUrl: product.imageUrl ?? null,
          categoryId: product.categoryId ?? null,
          gender: product.gender,
          brand: product.brand ?? null,
          totalStock: productVariants.reduce(
            (sum, variant) => sum + variant.availableStock,
            0,
          ),
          exhibitionStock: productVariants.reduce(
            (sum, variant) => sum + variant.exhibitionStock,
            0,
          ),
          boxedStock: productVariants.reduce(
            (sum, variant) => sum + variant.boxedStock,
            0,
          ),
          closedBoxCount: closedBoxes.filter(
            (box) => box.productId === product.id,
          ).length,
          // Solo con `sort=vendidos`: unidades vendidas en los últimos 30 días.
          ...(opts?.sort === 'vendidos'
            ? { vendidos30d: vendidosPorProducto.get(product.id) ?? 0 }
            : {}),
          variants: productVariants,
        },
      ];
    });

    return { data, hasMore: raw.length > limit };
  }
}
