import { z } from 'zod';

const numberText = z.string().regex(/^-?\d+(?:\.\d+)?$/).transform(Number);
const labels = z.tuple([z.object({ value: z.string().trim().min(1).max(120) })]).rest(z.unknown());
const wttrResult = z.object({
  nearest_area: z.tuple([z.object({ areaName: labels, region: labels, country: labels })]).rest(z.unknown()),
  current_condition: z.tuple([z.object({
    localObsDateTime: z.string().max(64), temp_C: numberText, humidity: numberText,
    windspeedKmph: numberText, weatherDesc: labels,
  })]).rest(z.unknown()),
  weather: z.array(z.object({
    date: z.iso.date(), mintempC: numberText, maxtempC: numberText,
    hourly: z.array(z.object({ chanceofrain: numberText })).min(1).max(24),
  })).min(1).max(3),
});
const geocoding = z.object({
  results: z.tuple([z.object({
    name: z.string().max(120), country: z.string().max(120).optional(),
    admin1: z.string().max(120).optional(),
    latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180),
  })]).rest(z.unknown()),
});
const samples = z.array(z.number().nullable()).min(1).max(3);
const meteoResult = z.object({
  current: z.object({
    time: z.string().max(32), temperature_2m: z.number(), relative_humidity_2m: z.number(),
    wind_speed_10m: z.number(), weather_code: z.number(),
  }),
  daily: z.object({
    time: z.array(z.iso.date()).min(1).max(3), temperature_2m_min: samples, temperature_2m_max: samples,
    precipitation_probability_max: samples,
  }),
});

export const weatherArgs = z.strictObject({
  location: z.string().trim().min(2).max(100)
    .regex(/^[\p{L}\p{M}\d][\p{L}\p{M}\d .,'’()-]*$/u)
    .describe('Tên thành phố hoặc khu vực, kèm tỉnh hay quốc gia nếu cần phân biệt.'),
});

async function readJson(url: URL, send: typeof fetch): Promise<unknown> {
  try {
    const response = await send(url, { redirect: 'error', signal: AbortSignal.timeout(3_500) });
    if (response.ok) return await response.json();
    await response.body?.cancel();
  } catch {
    return undefined;
  }
}

export async function lookupWeather(location: string, send = fetch, allowed = () => true) {
  if (!allowed()) return;
  const wttr = new URL(`https://wttr.in/${encodeURIComponent(location)}`);
  const json = new URL(wttr);
  json.searchParams.set('format', 'j1');
  const primary = wttrResult.safeParse(await readJson(json, send));
  if (!allowed()) return;
  if (primary.success) {
    const [area] = primary.data.nearest_area;
    const [current] = primary.data.current_condition;
    return {
      source: { title: 'wttr.in', url: wttr.href },
      location: [...new Set([area.areaName[0].value, area.region[0].value, area.country[0].value])].join(', '),
      current: {
        localTime: current.localObsDateTime, temperatureC: current.temp_C, humidityPct: current.humidity,
        windKph: current.windspeedKmph, condition: current.weatherDesc[0].value,
      },
      days: primary.data.weather.map(day => ({
        date: day.date, lowC: day.mintempC, highC: day.maxtempC,
        maxRainProbabilityPct: Math.max(...day.hourly.map(hour => hour.chanceofrain)),
      })),
    };
  }

  const geo = new URL('https://geocoding-api.open-meteo.com/v1/search');
  geo.search = new URLSearchParams({ name: location, count: '1', language: 'vi' }).toString();
  const found = geocoding.safeParse(await readJson(geo, send));
  if (!found.success || !allowed()) return;
  const [area] = found.data.results;
  const forecast = new URL('https://api.open-meteo.com/v1/forecast');
  forecast.search = new URLSearchParams({
    latitude: String(area.latitude), longitude: String(area.longitude), forecast_days: '3', timezone: 'auto',
    current: 'temperature_2m,relative_humidity_2m,wind_speed_10m,weather_code',
    daily: 'temperature_2m_min,temperature_2m_max,precipitation_probability_max',
  }).toString();
  const result = meteoResult.safeParse(await readJson(forecast, send));
  if (!result.success || !allowed()) return;
  const { current, daily } = result.data;
  return {
    source: { title: 'Open-Meteo', url: forecast.href },
    location: [...new Set([area.name, area.admin1, area.country].filter(Boolean))].join(', '),
    current: {
      localTime: current.time, temperatureC: current.temperature_2m, humidityPct: current.relative_humidity_2m,
      windKph: current.wind_speed_10m, weatherCodeWmo: current.weather_code,
    },
    days: daily.time.map((date, index) => ({
      date, lowC: daily.temperature_2m_min[index], highC: daily.temperature_2m_max[index],
      maxPrecipitationProbabilityPct: daily.precipitation_probability_max[index],
    })),
  };
}
