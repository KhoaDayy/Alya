import { z } from 'zod';
import type { ToolFailure, ToolResult } from '../tools/contracts.js';
import { cancelledResearch, missingResearchData, researchHttpFailure, researchRequestFailure } from './research-http.js';

const numberText = z.string().regex(/^-?\d+(?:\.\d+)?$/).transform(Number);
const labels = z.tuple([z.object({ value: z.string().trim().min(1).max(120) })]).rest(z.unknown());
const isoDate = z.iso.date();
const localObservation = z.string().regex(/^\d{4}-\d{2}-\d{2} (?:0?[1-9]|1[0-2]):[0-5]\d (?:AM|PM)$/)
  .refine(time => isoDate.safeParse(time.slice(0, 10)).success);
const wttrResult = z.object({
  nearest_area: z.tuple([z.object({ areaName: labels, region: labels, country: labels })]).rest(z.unknown()),
  current_condition: z.tuple([z.object({
    localObsDateTime: localObservation, temp_C: numberText, humidity: numberText,
    windspeedKmph: numberText, weatherDesc: labels,
  })]).rest(z.unknown()),
  weather: z.array(z.object({
    date: isoDate, mintempC: numberText, maxtempC: numberText,
    hourly: z.array(z.object({ chanceofrain: numberText.pipe(z.number().min(0).max(100)) })).min(1).max(24),
  })).min(1).max(3),
});
const geocoding = z.object({
  results: z.array(z.object({
    name: z.string().trim().min(1).max(120), country: z.string().max(120).optional(),
    admin1: z.string().max(120).optional(), timezone: z.string().max(64).optional(),
    feature_code: z.string().max(12).optional(),
    latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
  })).max(10).default([]),
});
const samples = z.array(z.number().nullable()).max(3).default([]);
const meteoResult = z.object({
  timezone: z.string().max(64).optional(),
  current: z.object({
    time: z.iso.datetime({ local: true }).refine(time => !time.endsWith('Z')),
    temperature_2m: z.number(), relative_humidity_2m: z.number(),
    wind_speed_10m: z.number(), weather_code: z.number(),
  }),
  daily: z.object({
    time: z.array(isoDate).min(1).max(3), temperature_2m_min: samples, temperature_2m_max: samples,
    precipitation_probability_max: z.array(z.number().min(0).max(100).nullable()).max(3).default([]),
  }),
});

type WeatherDay = {
  date: string;
  lowC: number | null;
  highC: number | null;
} & ({ maxRainProbabilityPct: number } | { maxPrecipitationProbabilityPct: number | null });

type WeatherData = {
  source: { title: string; url: string };
  location: string;
  localDate: string;
  timezone?: string;
  units: typeof units;
  current: {
    localTime: string;
    temperatureC: number;
    humidityPct: number;
    windKph: number;
    condition?: string;
    weatherCodeWmo?: number;
  };
  days: WeatherDay[];
};

type WeatherResult = ToolResult<WeatherData>
  | { status: 'clarify'; options: string[] };
const units = { temperature: '°C', humidity: '%', windSpeed: 'km/h', probability: '%' } as const;

function failed(failure: ToolFailure) {
  return { status: 'error' as const, ...failure };
}

async function readJson(url: URL, send: typeof fetch, allowed: () => boolean, parentSignal?: AbortSignal): Promise<
  Extract<ToolResult, { status: 'ok' | 'error' }>
> {
  const active = () => !parentSignal?.aborted && allowed();
  if (!active()) return failed(cancelledResearch);
  const timeout = AbortSignal.timeout(3_500);
  try {
    const response = await send(url, { redirect: 'error', signal: parentSignal ? AbortSignal.any([timeout, parentSignal]) : timeout });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      return failed(active() ? researchHttpFailure(response.status) : cancelledResearch);
    }
    const data: unknown = await response.json();
    return active() ? { status: 'ok', data } : failed(cancelledResearch);
  } catch (error) {
    return failed(active() ? researchRequestFailure(error, timeout) : cancelledResearch);
  }
}

function placeName(...labels: (string | undefined)[]): string {
  return [...new Set(labels.filter(Boolean))].join(', ');
}

function normalizedPlace(value: string): string {
  return value.toLowerCase().normalize('NFD').replace(/đ/g, 'd').replace(/[^\p{L}\p{N}]/gu, '');
}

function weatherResult(data: WeatherData, issues: ToolFailure[] = []): WeatherResult {
  if (data.days.length < 3 || data.days.some(day => Object.values(day).includes(null))) {
    issues.push({ code: 'unavailable', message: 'Chỉ dùng ngày và số liệu có trong dự báo. Nguồn còn thiếu dữ liệu.' });
  }
  return issues.length ? { status: 'partial', data, issues } : { status: 'ok', data };
}

export async function lookupWeather(location: string, send = fetch, allowed = () => true, signal?: AbortSignal): Promise<WeatherResult> {
  const wttr = new URL(`https://wttr.in/${encodeURIComponent(location)}`);
  const json = new URL(wttr);
  json.searchParams.set('format', 'j1');
  const wttrResponse = await readJson(json, send, allowed, signal);
  if (wttrResponse.status === 'error' && wttrResponse.code === 'cancelled') return wttrResponse;
  const primary = wttrResult.safeParse(wttrResponse.status === 'ok' ? wttrResponse.data : undefined);

  const geo = new URL('https://geocoding-api.open-meteo.com/v1/search');
  geo.search = new URLSearchParams({ name: location, count: '10', language: 'vi' }).toString();
  const geoResponse = await readJson(geo, send, allowed, signal);
  if (geoResponse.status === 'error' && geoResponse.code === 'cancelled') return geoResponse;
  const found = geocoding.safeParse(geoResponse.status === 'ok' ? geoResponse.data : undefined);
  const candidates = found.success ? found.data.results : [];
  const requestedName = normalizedPlace(location.split(',')[0] ?? location);
  const exact = candidates.filter(area => normalizedPlace(area.name) === requestedName);
  const matching = exact.length ? exact : candidates;
  const settlements = matching.filter(area => area.feature_code?.startsWith('PPL'));
  const places = new Map((settlements.length ? settlements : matching).map(area => [
    placeName(area.name, area.admin1, area.country), area,
  ]));
  if (places.size > 1) return { status: 'clarify', options: [...places.keys()].slice(0, 3) };
  const [selected] = places.values();

  if (primary.success) {
    const [area] = primary.data.nearest_area;
    const [current] = primary.data.current_condition;
    const name = area.areaName[0].value;
    const region = area.region[0].value;
    const country = area.country[0].value;
    // A qualified lookup can resolve to a different wttr.in station. Use the geocoded forecast in that case.
    const qualifier = location.split(',')[1]?.trim();
    const matchesQualifier = !qualifier || [region, country].some(label => normalizedPlace(label) === normalizedPlace(qualifier));
    if (matchesQualifier && normalizedPlace(name) === (selected ? normalizedPlace(selected.name) : requestedName)) return weatherResult({
      source: { title: 'wttr.in', url: wttr.href },
      location: placeName(name, region, country),
      localDate: current.localObsDateTime.slice(0, 10),
      timezone: selected?.timezone,
      units,
      current: {
        localTime: current.localObsDateTime, temperatureC: current.temp_C, humidityPct: current.humidity,
        windKph: current.windspeedKmph, condition: current.weatherDesc[0].value,
      },
      days: primary.data.weather.map(day => ({
        date: day.date, lowC: day.mintempC, highC: day.maxtempC,
        maxRainProbabilityPct: Math.max(...day.hourly.map(hour => hour.chanceofrain)),
      })),
    }, selected ? [] : [{
      code: 'unavailable', message: 'Chưa đối chiếu được địa danh từ nguồn định vị. Hãy kiểm tra nơi được trả về.',
    }]);
  }

  if (!selected) {
    if (geoResponse.status === 'error') return geoResponse;
    if (wttrResponse.status === 'error' && !candidates.length) return wttrResponse;
    return failed(missingResearchData);
  }
  const forecast = new URL('https://api.open-meteo.com/v1/forecast');
  forecast.search = new URLSearchParams({
    latitude: String(selected.latitude), longitude: String(selected.longitude), forecast_days: '3', timezone: 'auto',
    temperature_unit: 'celsius', wind_speed_unit: 'kmh',
    current: 'temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code',
    daily: 'temperature_2m_min,temperature_2m_max,precipitation_probability_max',
  }).toString();
  const meteoResponse = await readJson(forecast, send, allowed, signal);
  if (meteoResponse.status === 'error') return meteoResponse;
  const result = meteoResult.safeParse(meteoResponse.data);
  if (!result.success) return failed(missingResearchData);
  const { current, daily } = result.data;
  return weatherResult({
    source: { title: 'Open-Meteo', url: forecast.href },
    location: placeName(selected.name, selected.admin1, selected.country),
    localDate: current.time.slice(0, 10),
    timezone: result.data.timezone ?? selected.timezone,
    units,
    current: {
      localTime: current.time, temperatureC: current.temperature_2m, humidityPct: current.relative_humidity_2m,
      windKph: current.wind_speed_10m, weatherCodeWmo: current.weather_code,
    },
    days: daily.time.map((date, index) => ({
      date, lowC: daily.temperature_2m_min[index] ?? null, highC: daily.temperature_2m_max[index] ?? null,
      maxPrecipitationProbabilityPct: daily.precipitation_probability_max[index] ?? null,
    })),
  });
}
