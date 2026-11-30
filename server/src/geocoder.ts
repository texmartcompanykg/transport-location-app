/**
 * Обратное геокодирование (п. 4.3.6): страна, область/регион, ближайший населённый пункт или трасса.
 * По умолчанию Nominatim (OpenStreetMap). У публичного сервера лимит 1 запрос/с; при двух точках
 * в сутки на машину этого хватает. Для большого парка лучше свой Nominatim или платный провайдер.
 */
export interface GeocodeResult {
  text: string;
  country: string | null;
}

export interface Geocoder {
  reverse(lat: number, lon: number): Promise<GeocodeResult | null>;
}

export interface NominatimAddress {
  country?: string;
  state?: string;
  region?: string;
  province?: string;
  county?: string;
  city?: string;
  town?: string;
  village?: string;
  hamlet?: string;
  municipality?: string;
}

export function formatAddress(addr: NominatimAddress, roadRef?: string | null): string | null {
  const settlement = addr.city ?? addr.town ?? addr.village ?? addr.hamlet ?? addr.municipality ?? addr.county;
  const region = addr.state ?? addr.region ?? addr.province;
  const parts = [addr.country, region, settlement].filter((p, i, arr): p is string => !!p && arr.indexOf(p) === i);
  if (parts.length === 0) return roadRef ? `трасса ${roadRef}` : null;
  return parts.join(', ') + (roadRef ? ` (трасса ${roadRef})` : '');
}

interface NominatimResponse {
  error?: string;
  category?: string;
  address?: NominatimAddress;
  namedetails?: Record<string, string>;
}

export class NominatimGeocoder implements Geocoder {
  private queue: Promise<unknown> = Promise.resolve();
  private cache = new Map<string, GeocodeResult | null>();

  constructor(
    private opts: { url: string; userAgent: string; email?: string; minIntervalMs?: number },
    private fetchImpl: typeof fetch = fetch,
  ) {}

  async reverse(lat: number, lon: number): Promise<GeocodeResult | null> {
    const key = `${lat.toFixed(3)},${lon.toFixed(3)}`;
    if (this.cache.has(key)) return this.cache.get(key)!;
    // zoom 10 — населённый пункт/район, zoom 17 — ближайшая дорога (номер трассы берём из ref)
    const area = await this.call(lat, lon, 10);
    const road = await this.call(lat, lon, 17);
    const ref = road?.category === 'highway' ? (road.namedetails?.ref ?? null) : null;
    const text = area ? formatAddress(area.address ?? {}, ref) : null;
    const result = text ? { text, country: area?.address?.country ?? null } : null;
    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(key, result);
    return result;
  }

  /** Запросы идут строго по одному с паузой, как требует политика Nominatim */
  private call(lat: number, lon: number, zoom: number): Promise<NominatimResponse | null> {
    const run = async () => {
      const u = new URL('/reverse', this.opts.url);
      const params: Record<string, string> = {
        format: 'jsonv2', lat: String(lat), lon: String(lon), zoom: String(zoom),
        addressdetails: '1', namedetails: '1', 'accept-language': 'ru',
      };
      if (this.opts.email) params.email = this.opts.email;
      u.search = new URLSearchParams(params).toString();
      const res = await this.fetchImpl(u, { headers: { 'User-Agent': this.opts.userAgent }, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`Nominatim HTTP ${res.status}`);
      const body = (await res.json()) as NominatimResponse;
      return body.error ? null : body;
    };
    const p = this.queue.then(run, run);
    const gap = this.opts.minIntervalMs ?? 1100;
    this.queue = p.catch(() => undefined).then(() => new Promise((r) => setTimeout(r, gap)));
    return p;
  }
}

export class NoopGeocoder implements Geocoder {
  async reverse(): Promise<GeocodeResult | null> {
    return null;
  }
}
