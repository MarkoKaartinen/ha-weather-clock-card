import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import clearDay from "@meteocons/svg/line/clear-day.svg?url";
import clearNight from "@meteocons/svg/line/clear-night.svg?url";
import cloudy from "@meteocons/svg/line/cloudy.svg?url";
import drizzle from "@meteocons/svg/line/drizzle.svg?url";
import fog from "@meteocons/svg/line/fog.svg?url";
import hail from "@meteocons/svg/line/hail.svg?url";
import unavailable from "@meteocons/svg/line/not-available.svg?url";
import overcast from "@meteocons/svg/line/overcast.svg?url";
import partlyCloudyDay from "@meteocons/svg/line/partly-cloudy-day.svg?url";
import partlyCloudyNight from "@meteocons/svg/line/partly-cloudy-night.svg?url";
import rain from "@meteocons/svg/line/rain.svg?url";
import snow from "@meteocons/svg/line/snow.svg?url";
import thunderstorms from "@meteocons/svg/line/thunderstorms.svg?url";
import wind from "@meteocons/svg/line/wind.svg?url";
import { formatTemperature, formatWind, forecastDate, iconName, isKnownCondition, windArrow, type Forecast } from "./weather-utils";
import en from "../translations/en.json";
import fi from "../translations/fi.json";

type HassEntity = { state: string; attributes: Record<string, unknown> };
type Hass = {
  states: Record<string, HassEntity>;
  locale: { language: string; time_format?: "12" | "24" };
  config: { time_zone: string };
  connection: { subscribeMessage: (callback: (message: any) => void, message: Record<string, unknown>, options?: Record<string, unknown>) => Promise<() => void> };
  callService: <T = unknown>(domain: string, service: string, data?: Record<string, unknown>, target?: Record<string, unknown>, returnResponse?: boolean) => Promise<T>;
  callWS: <T = unknown>(message: Record<string, unknown>) => Promise<T>;
};
type SensorConfig = { entity: string; label: string; unit?: string };
type CardConfig = {
  type?: string;
  current_weather: string;
  hourly_weather?: string;
  daily_weather?: string;
  temperature_entity?: string;
  sensors?: SensorConfig[];
  calendars?: string[];
  hourly_forecast_count?: number;
  daily_forecast_count?: number;
  show_hourly_forecast?: boolean;
  show_daily_forecast?: boolean;
  show_calendar?: boolean;
  show_calendar_icon?: boolean;
  calendar_title?: string;
  calendar_icon?: string;
  labels?: Record<string, string>;
};
type CalendarEvent = { summary?: string; start: string; end: string };
type ActionResult<T> = { response?: T };
declare global { interface Window { customCards?: Array<Record<string, string>>; } }

// The last received forecasts are kept in localStorage so a freshly opened
// dashboard can render them immediately, before the WebSocket subscription has
// delivered its first message. This avoids the card growing once forecasts load.
type ForecastType = "hourly" | "daily";
const FORECAST_TYPES: ForecastType[] = ["hourly", "daily"];
const FORECAST_RETRY_MS = 30_000;
const FORECAST_CACHE_PREFIX = "weather-clock-card:forecast:";
function readForecastCache(entity: string, type: ForecastType): Forecast[] | undefined {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(`${FORECAST_CACHE_PREFIX}${type}:${entity}`) ?? "null");
    return Array.isArray(parsed) && parsed.length ? (parsed as Forecast[]) : undefined;
  } catch { return undefined; }
}
function writeForecastCache(entity: string, type: ForecastType, data: Forecast[]): void {
  try { window.localStorage.setItem(`${FORECAST_CACHE_PREFIX}${type}:${entity}`, JSON.stringify(data)); } catch { /* Storage can be unavailable or full. */ }
}

const ICONS: Record<string, string> = {
  "clear-day": clearDay, "clear-night": clearNight, cloudy, drizzle, fog, hail,
  "not-available": unavailable, overcast, "partly-cloudy-day": partlyCloudyDay,
  "partly-cloudy-night": partlyCloudyNight, rain, snow, thunderstorms, wind,
};

@customElement("weather-clock-card")
export class WeatherClockCard extends LitElement {
  @property({ attribute: false }) public hass?: Hass;
  @state() private hourly: Forecast[] = [];
  @state() private daily: Forecast[] = [];
  // True once forecast data (cached or live) or a definitive failure has been seen.
  // Until then an invisible placeholder reserves the section's height.
  @state() private hourlyLoaded = false;
  @state() private dailyLoaded = false;
  @state() private events: CalendarEvent[] = [];
  @state() private now = new Date();
  private config?: CardConfig;
  private unsubscribers: Array<() => void> = [];
  private eventsByCalendar = new Map<string, CalendarEvent[]>();
  private clock?: number;
  private refreshTimer?: number;
  // Incremented whenever forecast loading is torn down or restarted, so late
  // async results and subscription callbacks from older runs can be ignored.
  private dataVersion = 0;
  private calendarsRequested = false;
  private forecastUnsubscribers = new Map<ForecastType, () => void>();
  private forecastPending = new Set<ForecastType>();
  private forecastRetryAt = new Map<ForecastType, number>();
  // Forecast types for which the live subscription has already delivered data.
  private liveForecasts = new Set<ForecastType>();

  static getConfigElement() { return document.createElement("weather-clock-card-editor"); }
  static getStubConfig() { return { current_weather: "weather.home" }; }
  static getConfigForm() { return undefined; }
  getCardSize() { return 6; }
  getGridOptions() { return { columns: 6, min_columns: 3 }; }

  public setConfig(config: CardConfig): void {
    if (!config.current_weather) throw new Error("current_weather is required");
    const previous = this.config;
    this.config = config;
    // Only restart forecast loading when the forecast entities change. Other
    // option changes keep the working subscriptions and the data on screen.
    if (!previous || this.forecastEntity("hourly", previous) !== this.forecastEntity("hourly") || this.forecastEntity("daily", previous) !== this.forecastEntity("daily")) {
      this.resetForecasts();
    }
    this.calendarsRequested = false;
    this.loadData();
  }

  connectedCallback(): void {
    super.connectedCallback();
    this.scheduleClock();
    // Forecasts are kept fresh by the WebSocket subscription. Only calendar
    // events need a timed refresh (for example when the date rolls over).
    this.refreshTimer = window.setInterval(() => void this.fetchCalendars(), 15 * 60 * 1000);
    this.loadData();
  }
  disconnectedCallback(): void {
    super.disconnectedCallback();
    if (this.clock) window.clearTimeout(this.clock);
    if (this.refreshTimer) window.clearInterval(this.refreshTimer);
    this.teardownSubscriptions();
    this.calendarsRequested = false;
  }
  protected updated(changed: Map<string, unknown>): void {
    // Only load what is missing. Working subscriptions are never touched by
    // ordinary hass updates, and failed ones are retried with a backoff.
    if (changed.has("hass")) this.loadData();
  }

  private forecastEntity(type: ForecastType, config = this.config): string {
    return (type === "hourly" ? config?.hourly_weather : config?.daily_weather) ?? config?.current_weather ?? "";
  }
  private forecastEnabled(type: ForecastType): boolean {
    return (type === "hourly" ? this.config?.show_hourly_forecast : this.config?.show_daily_forecast) !== false;
  }
  // A forecast type that is switched off is neither fetched nor subscribed to.
  private releaseForecast(type: ForecastType): void {
    this.forecastUnsubscribers.get(type)?.();
    this.forecastUnsubscribers.delete(type);
    this.forecastRetryAt.delete(type);
    this.liveForecasts.delete(type);
  }
  private loadData(): void {
    if (!this.hass || !this.config) return;
    for (const type of FORECAST_TYPES) void this.loadForecast(type);
    if (!this.calendarsRequested) {
      this.calendarsRequested = true;
      void this.fetchCalendars();
    }
  }

  private scheduleClock(): void {
    this.now = new Date();
    this.requestUpdate();
    const delay = 60_000 - (Date.now() % 60_000) + 25;
    this.clock = window.setTimeout(() => this.scheduleClock(), delay);
  }

  private teardownSubscriptions(): void {
    this.dataVersion += 1;
    this.forecastUnsubscribers.forEach((unsubscribe) => unsubscribe());
    this.forecastUnsubscribers.clear();
    this.forecastPending.clear();
    this.forecastRetryAt.clear();
    this.liveForecasts.clear();
    this.unsubscribers.splice(0).forEach((unsubscribe) => unsubscribe());
    this.eventsByCalendar.clear();
  }
  private resetForecasts(): void {
    this.teardownSubscriptions();
    this.hourly = []; this.daily = [];
    this.hourlyLoaded = false; this.dailyLoaded = false;
  }
  // Loads one forecast type unless it is already subscribed, loading, or waiting
  // out a retry backoff. Safe to call on every hass update.
  private async loadForecast(type: ForecastType): Promise<void> {
    if (!this.hass || !this.config) return;
    if (!this.forecastEnabled(type)) { this.releaseForecast(type); return; }
    if (this.forecastPending.has(type) || this.forecastUnsubscribers.has(type)) return;
    if (Date.now() < (this.forecastRetryAt.get(type) ?? 0)) return;
    const entity = this.forecastEntity(type);
    const version = this.dataVersion;
    this.forecastPending.add(type);
    // Render the last known forecast synchronously, then let the service
    // response supply the first fresh frame and the subscription keep it live.
    this.loadCachedForecast(entity, type);
    const [, subscribed] = await Promise.all([this.fetchForecast(entity, type, version), this.subscribeForecast(entity, type, version)]);
    if (version !== this.dataVersion) return;
    this.forecastPending.delete(type);
    // Both routes have settled: stop reserving placeholder space either way.
    this.markLoaded(type);
    if (!subscribed) this.forecastRetryAt.set(type, Date.now() + FORECAST_RETRY_MS);
  }
  private async fetchForecast(entity: string, type: ForecastType, version: number): Promise<void> {
    if (!this.hass) return;
    try {
      const result = await this.hass.callWS<ActionResult<Record<string, { forecast?: Forecast[] }>>>({
        type: "call_service", domain: "weather", service: "get_forecasts",
        service_data: { type }, target: { entity_id: entity }, return_response: true,
      });
      const forecast = result.response?.[entity]?.forecast;
      // Ignore the response if the config changed or live data got here first.
      if (version !== this.dataVersion || this.liveForecasts.has(type) || !forecast?.length) return;
      this.applyForecast(type, forecast);
      writeForecastCache(entity, type, forecast);
    } catch (error) {
      console.warn("Weather Clock Card could not load initial forecast", type, entity, error);
    }
  }
  private async subscribeForecast(entity: string, type: ForecastType, version: number): Promise<boolean> {
    if (!this.hass) return false;
    try {
      const unsubscribe = await this.hass.connection.subscribeMessage(
        (message) => {
          if (version !== this.dataVersion) return;
          const forecast = message?.forecast ?? message?.event?.forecast;
          const data = Array.isArray(forecast) ? (forecast as Forecast[]) : [];
          // An empty or malformed event must not wipe usable data or stop the
          // service response from filling the card.
          if (!data.length) return;
          this.liveForecasts.add(type);
          this.applyForecast(type, data);
          writeForecastCache(entity, type, data);
        },
        { type: "weather/subscribe_forecast", entity_id: entity, forecast_type: type },
      );
      // The card was reconfigured, detached or the forecast switched off while the
      // subscription was being set up: close it right away instead of leaking it.
      if (version !== this.dataVersion || !this.forecastEnabled(type)) { unsubscribe(); return true; }
      this.forecastUnsubscribers.set(type, unsubscribe);
      return true;
    } catch (error) {
      console.warn("Weather Clock Card could not subscribe to forecast", type, entity, error);
      return false;
    }
  }
  private loadCachedForecast(entity: string, type: ForecastType): void {
    // Never let stale cached data overwrite data that has already arrived live.
    if (this.liveForecasts.has(type)) return;
    const attribute = this.hass?.states[entity]?.attributes.forecast;
    const forecast = Array.isArray(attribute) && attribute.length ? (attribute as Forecast[]) : readForecastCache(entity, type);
    if (forecast) this.applyForecast(type, forecast);
  }
  private applyForecast(type: ForecastType, data: Forecast[]): void {
    if (type === "hourly") this.hourly = data; else this.daily = data;
    this.markLoaded(type);
  }
  private markLoaded(type: ForecastType): void {
    if (type === "hourly") this.hourlyLoaded = true; else this.dailyLoaded = true;
  }
  private async fetchCalendars(): Promise<void> {
    if (!this.hass || !this.config) return;
    const start = new Date(this.now); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(end.getDate() + 1);
    const calendars = this.config.calendars ?? [];
    const responses = await Promise.all(calendars.map(async (entity) => {
      try {
        const actionResult = await this.hass!.callWS<ActionResult<Record<string, { events?: CalendarEvent[] }>>>({
          type: "call_service", domain: "calendar", service: "get_events",
          service_data: { start_date_time: start.toISOString(), end_date_time: end.toISOString() }, target: { entity_id: entity }, return_response: true,
        });
        const events = actionResult.response?.[entity]?.events ?? [];
        if (events.length) return events;
      } catch { /* A calendar can expose only its next-event message. */ }
      const message = this.hass?.states[entity]?.attributes.message;
      return typeof message === "string" && message ? [{ summary: message, start: start.toISOString(), end: end.toISOString() }] : [];
    }));
    this.events = responses.flat().sort((a, b) => String(a.start).localeCompare(String(b.start)));
  }
  private async subscribeCalendar(entity: string): Promise<void> {
    if (!this.hass) return;
    const start = new Date(this.now); start.setHours(0, 0, 0, 0);
    const end = new Date(start); end.setDate(end.getDate() + 1);
    try {
      const unsubscribe = await this.hass.connection.subscribeMessage((message) => {
        const incoming = (message.events ?? message.event?.events ?? []) as CalendarEvent[];
        this.eventsByCalendar.set(entity, incoming);
        this.events = [...this.eventsByCalendar.values()].flat().sort((a, b) => String(a.start).localeCompare(String(b.start)));
      }, { type: "calendar/event/subscribe", entity_id: entity, start: start.toISOString(), end: end.toISOString() });
      this.unsubscribers.push(unsubscribe);
    } catch { /* Calendar support is optional. */ }
  }

  private t(key: keyof typeof en.card, fallback: string): string {
    const dictionary = this.locale().toLowerCase().startsWith("fi") ? fi.card : en.card;
    return this.config?.labels?.[key] ?? dictionary[key] ?? fallback;
  }
  private locale(): string { return this.hass?.locale.language ?? navigator.language; }
  private weatherEntity(): HassEntity | undefined { return this.hass?.states[this.config!.current_weather]; }
  private formatTime(date: Date): string {
    return new Intl.DateTimeFormat(this.locale(), { hour: "2-digit", minute: "2-digit", hour12: this.hass?.locale.time_format === "12" }).format(date);
  }
  private icon(condition?: string, date?: string): string {
    const isNight = date ? [21, 22, 23, 0, 1, 2, 3, 4, 5].includes(forecastDate(date).getHours()) : this.now.getHours() < 6 || this.now.getHours() > 20;
    return ICONS[iconName(condition, isNight)] ?? unavailable;
  }
  private conditionLabel(condition?: string): string {
    if (!condition) return "—";
    if (!isKnownCondition(condition)) return `${this.t("unknown_condition", "Unknown condition")}: ${condition}`;
    const dictionary = this.locale().toLowerCase().startsWith("fi") ? fi.conditions : en.conditions;
    return dictionary[condition as keyof typeof en.conditions] ?? condition.replaceAll("-", " ");
  }
  private renderForecast(item: Forecast, daily = false): TemplateResult {
    const unit = (this.weatherEntity()?.attributes.temperature_unit as string | undefined) ?? "°";
    const date = forecastDate(item.datetime);
    const heading = daily
      ? new Intl.DateTimeFormat(this.locale(), { weekday: "short", day: "numeric", month: "numeric" }).format(date)
      : this.formatTime(date);
    return html`<div class="forecast-item">
      <div class="forecast-time">${heading}</div>
      <img class="forecast-icon" src=${this.icon(item.condition, item.datetime)} alt=${item.condition ?? ""} />
      <div class="forecast-temperature">${formatTemperature(item.temperature, unit)}</div>
      ${daily ? nothing : html`<div class="wind">${windArrow(item.wind_bearing)} ${formatWind(item.wind_speed, this.weatherEntity()?.attributes.wind_speed_unit as string ?? "")}</div>${item.wind_gust_speed !== undefined ? html`<div class="gust">💨 ${formatWind(item.wind_gust_speed, this.weatherEntity()?.attributes.wind_speed_unit as string ?? "")}</div>` : nothing}`}
    </div>`;
  }
  // Invisible stand-in with the same markup as real forecast items, so the card
  // keeps its final height while the first forecast is still loading.
  private renderPlaceholder(kind: ForecastType, count: number): TemplateResult {
    const daily = kind === "daily";
    const items = Array.from({ length: count }, () => ({ datetime: this.now.toISOString(), wind_gust_speed: daily ? undefined : 0 }));
    return html`<section class="forecast ${kind} placeholder" aria-hidden="true">${items.map((item) => this.renderForecast(item, daily))}</section>`;
  }
  render(): TemplateResult {
    if (!this.config || !this.hass) return html``;
    const weather = this.weatherEntity();
    const attributes = weather?.attributes ?? {};
    const condition = weather?.state;
    const unit = (attributes.temperature_unit as string | undefined) ?? "°";
    const temperature = this.config.temperature_entity ? this.hass.states[this.config.temperature_entity]?.state : attributes.temperature;
    const hourly = this.hourly
      .filter((item) => forecastDate(item.datetime).getTime() > this.now.getTime())
      .slice(0, this.config.hourly_forecast_count ?? 5);
    const today = new Date(this.now); today.setHours(0, 0, 0, 0);
    const daily = this.daily
      .filter((item) => { const date = forecastDate(item.datetime); date.setHours(0, 0, 0, 0); return date.getTime() > today.getTime(); })
      .slice(0, this.config.daily_forecast_count ?? 5);
    const calendarEvents = this.events.length ? this.events : (this.config.calendars ?? []).flatMap((entity) => {
      const message = this.hass?.states[entity]?.attributes.message;
      return typeof message === "string" && message ? [{ summary: message, start: "", end: "" }] : [];
    });
    return html`<ha-card>
      <section class="current" part="current">
        <div class="date">${new Intl.DateTimeFormat(this.locale(), { weekday: "long", day: "numeric", month: "long" }).format(this.now)}</div>
        <div class="current-main">
          <div class="current-copy">
          <time class="clock">${this.formatTime(this.now)}</time>
          <div class="condition">${this.conditionLabel(condition)}</div>
          <div class="temperature-row"><div class="temperature">${formatTemperature(temperature, unit)}</div>
            <div class="sensor-list">${(this.config.sensors ?? []).map((sensor) => html`<div>${sensor.label}: ${formatTemperature(this.hass?.states[sensor.entity]?.state, sensor.unit ?? unit)}</div>`)}</div>
          </div>
          <div class="wind-details">${windArrow(attributes.wind_bearing as number | string)} ${formatWind(attributes.wind_speed, attributes.wind_speed_unit as string ?? "")}${attributes.wind_gust_speed !== undefined ? html`<span>💨 ${formatWind(attributes.wind_gust_speed, attributes.wind_speed_unit as string ?? "")}</span>` : nothing}</div>
          </div>
          <img class="current-icon" src=${this.icon(condition)} alt=${condition ?? ""} />
        </div>
      </section>
      ${this.config.show_calendar !== false ? html`<section class="calendar" part="calendar">${this.config.show_calendar_icon ? html`<ha-icon icon=${this.config.calendar_icon ?? "mdi:calendar-today"}></ha-icon>` : nothing}<div><strong>${this.config.calendar_title ?? this.t("today", "Today")}</strong>${calendarEvents.length ? calendarEvents.map((event) => html`<div>${event.start?.includes("T") ? `${this.eventTime(event)} ` : ""}${event.summary ?? ""}</div>`) : html`<div class="muted">${this.t("no_events", "No events today")}</div>`}</div></section>` : nothing}
      ${this.config.show_hourly_forecast === false ? nothing : hourly.length ? html`<section class="forecast hourly" part="hourly-forecast">${hourly.map((item) => this.renderForecast(item))}</section>` : this.hourlyLoaded ? nothing : this.renderPlaceholder("hourly", this.config.hourly_forecast_count ?? 5)}
      ${this.config.show_daily_forecast === false ? nothing : daily.length ? html`<section class="forecast daily" part="daily-forecast">${daily.map((item) => this.renderForecast(item, true))}</section>` : this.dailyLoaded ? nothing : this.renderPlaceholder("daily", this.config.daily_forecast_count ?? 5)}
    </ha-card>`;
  }
  private eventTime(event: CalendarEvent): string {
    if (!event.start.includes("T")) return this.t("all_day", "All day");
    return this.formatTime(new Date(event.start));
  }

  static styles = css`
    :host { display:block; align-self:start; --weather-clock-accent: var(--primary-color); --weather-clock-icon-size: 170px; --weather-clock-clock-size: 60px; }
    ha-card { height:auto; overflow:hidden; color:var(--primary-text-color); background:var(--ha-card-background, var(--card-background-color)); border-radius:var(--ha-card-border-radius, 24px); }
    section { box-sizing:border-box; } .current { padding:12px 24px; } .current-main { display:flex; align-items:center; justify-content:space-between; gap:16px; } .date,.condition { font-weight:700; text-transform:uppercase; letter-spacing:.02em; } .date { font-size:1rem; margin-bottom:4px; } .clock { display:block; font-size:var(--weather-clock-clock-size); font-weight:800; line-height:1; margin:4px 0 12px; letter-spacing:-.06em; } .condition { font-size:1rem; } .temperature-row { display:flex; align-items:center; gap:16px; margin:4px 0 8px; } .temperature { font-size:40px; font-weight:800; line-height:1; letter-spacing:-.06em; } .sensor-list { font-size:14px; font-weight:700; line-height:1.35; text-transform:uppercase; } .wind-details { font-size:14px; font-weight:700; } .wind-details span { margin-left:8px; } .current-icon { width:var(--weather-clock-icon-size); min-width:var(--weather-clock-icon-size); height:var(--weather-clock-icon-size); object-fit:contain; }
    .calendar { display:flex; gap:12px; align-items:center; padding:12px 24px; border-top:1px solid var(--divider-color); border-bottom:1px solid var(--divider-color); line-height:1.25; } .calendar ha-icon { color:var(--weather-clock-accent); } .calendar strong { display:block; margin-bottom:0; } .muted { color:var(--secondary-text-color); }
    .forecast { display:flex; align-items:start; justify-content:space-between; gap:8px; padding:12px 16px; } .daily { border-top:1px solid var(--divider-color); } .forecast-item { display:flex; flex:1 1 0; flex-direction:column; align-items:center; gap:2px; min-width:0; align-self:start; text-align:center; font-weight:700; line-height:1.15; } .forecast-time { min-height:0; margin:0; font-size:16px; line-height:1.2; text-transform:capitalize; } .placeholder { visibility:hidden; } .forecast-icon { display:block; width:88px; height:88px; object-fit:contain; margin:-10px auto -8px; } .forecast-temperature { font-size:18px; } .wind,.gust { white-space:nowrap; margin:0; font-size:14px; }
    @media (max-width: 500px) { .current { padding:16px 22px; } .calendar { padding:6px 22px; } .clock { font-size:3.7rem; } .forecast { padding:8px; gap:2px; } .forecast-icon { width:66px; height:66px; margin:-7px auto -6px; } .forecast-time { font-size:.85rem; } .forecast-temperature { font-size:1.25rem; } .wind,.gust { font-size:.75rem; } }
  `;
}

@customElement("weather-clock-card-editor")
class WeatherClockCardEditor extends LitElement {
  @property({ attribute: false }) public hass?: Hass;
  @state() private config: CardConfig = { current_weather: "" };
  public setConfig(config: CardConfig): void {
    this.config = { type: "custom:weather-clock-card", show_hourly_forecast: true, show_daily_forecast: true, ...config };
    this.requestUpdate();
  }
  private change(): void {
    this.dispatchEvent(new CustomEvent("config-changed", { detail: { config: this.config }, bubbles: true, composed: true }));
  }
  private label(key: keyof typeof en.editor): string {
    const dictionary = this.hass?.locale.language.toLowerCase().startsWith("fi") ? fi.editor : en.editor;
    return dictionary[key] ?? en.editor[key];
  }
  private get formData(): Omit<CardConfig, "type"> {
    const { type: _type, ...data } = this.config;
    return data;
  }
  private updateSensors(sensors: SensorConfig[]): void {
    this.config = { ...this.config, sensors };
    this.change();
  }
  private renderSensors() {
    const sensors = this.config.sensors ?? [];
    const language = this.hass?.locale.language.toLowerCase().startsWith("fi");
    return html`<div class="sensors"><h3>${language ? "Lisäsensorit" : "Additional sensors"}</h3>
      ${sensors.map((sensor, index) => html`<div class="sensor-row">
        <ha-form .hass=${this.hass} .data=${sensor} .schema=${[
          { name: "entity", selector: { entity: { domain: "sensor" } } },
          { name: "label", selector: { text: {} } },
        ]} .computeLabel=${(schema: { name: string }) => schema.name === "entity" ? (language ? "Sensori" : "Sensor") : (language ? "Otsikko" : "Label")}
          @value-changed=${(event: CustomEvent) => this.updateSensors(sensors.map((item, itemIndex) => itemIndex === index ? event.detail.value : item))}></ha-form>
        <button class="remove" @click=${() => this.updateSensors(sensors.filter((_, itemIndex) => itemIndex !== index))} aria-label="Remove sensor">×</button>
      </div>`)}
      ${sensors.length < 3 ? html`<button class="add" @click=${() => this.updateSensors([...sensors, { entity: "", label: "" }])}>${language ? "Lisää sensori" : "Add sensor"}</button>` : nothing}
    </div>`;
  }
  render() { return html`<ha-card><div class="editor"><ha-form .hass=${this.hass} .data=${this.formData} .computeLabel=${(schema: { name: string }) => this.label(schema.name as keyof typeof en.editor)} .schema=${[
    { name: "current_weather", required: true, selector: { entity: { domain: "weather" } } },
    { name: "hourly_weather", selector: { entity: { domain: "weather" } } },
    { name: "daily_weather", selector: { entity: { domain: "weather" } } },
    { name: "temperature_entity", selector: { entity: { domain: "sensor" } } },
    { name: "calendars", selector: { entity: { domain: "calendar", multiple: true } } },
    { name: "hourly_forecast_count", selector: { number: { min: 1, max: 12, mode: "box" } } },
    { name: "daily_forecast_count", selector: { number: { min: 1, max: 12, mode: "box" } } },
    { name: "show_hourly_forecast", selector: { boolean: {} } },
    { name: "show_daily_forecast", selector: { boolean: {} } },
    { name: "show_calendar", selector: { boolean: {} } },
    { name: "show_calendar_icon", selector: { boolean: {} } },
    { name: "calendar_title", selector: { text: {} } },
    { name: "calendar_icon", selector: { icon: {} } },
  ]} @value-changed=${(event: CustomEvent) => { this.config = { ...this.config, ...event.detail.value }; this.change(); }}></ha-form>${this.renderSensors()}</div></ha-card>`; }
  static styles = css`.editor { padding: 16px; } .sensors { border-top: 1px solid var(--divider-color); margin-top: 18px; padding-top: 14px; } h3 { margin:0 0 10px; font-size:1rem; } .sensor-row { display:grid; grid-template-columns:1fr auto; align-items:start; gap:8px; margin:8px 0; } .remove,.add { border:0; border-radius:8px; background:var(--secondary-background-color); color:var(--primary-text-color); cursor:pointer; font:inherit; padding:8px 12px; } .remove { font-size:1.35rem; line-height:1; }`;
}

window.customCards = window.customCards || [];
window.customCards.push({ type: "weather-clock-card", name: "Weather Clock Card", description: "Clock, weather forecasts and today's calendar events." });
