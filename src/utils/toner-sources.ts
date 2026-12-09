import type { HomeAssistant } from 'custom-card-helpers';
import type { HassEntity } from 'home-assistant-js-websocket';

export const TONER_COLORS = ['cyan', 'magenta', 'yellow', 'black'] as const;
export type TonerColor = (typeof TONER_COLORS)[number];

export type TonerOrigin = 'manual' | 'attribute' | 'auto';

export type TonerSource = {
  color: TonerColor;
  origin: TonerOrigin;
  /** Set for entity-backed sources (origin manual/auto). */
  entityId?: string;
  /** Undefined when the backing entity is unavailable/non-numeric. */
  level?: number;
};

const COLOR_WORDS: Record<TonerColor, string[]> = {
  cyan: ['cyan'],
  magenta: ['magenta'],
  yellow: ['yellow'],
  black: ['black'],
};

/** The original attribute contract: `domain: "printer"` plus a numeric `black_level`. */
export function hasAttributeContract(stateObj: HassEntity | undefined): boolean {
  return !!stateObj && stateObj.attributes?.domain === 'printer' && typeof stateObj.attributes?.black_level === 'number';
}

/**
 * Find cartridge sensors on the same device as the given entity.
 *
 * Looks up the entity's device in the registry, collects its percent sensors
 * and assigns them to colors by matching color words against the friendly
 * name / entity id. Sensors that are currently unavailable are still
 * considered (their unit attribute may be stripped), the name match alone
 * decides then.
 */
export function autoDiscoverTonerEntities(hass: HomeAssistant, entityId?: string): Partial<Record<TonerColor, string>> {
  const registry = hass.entities;
  const deviceId = entityId ? registry?.[entityId]?.device_id : undefined;
  if (!registry || !deviceId) return {};

  const candidates = Object.values(registry)
    .filter((entry) => entry.device_id === deviceId && entry.entity_id.startsWith('sensor.'))
    .map((entry) => ({ entityId: entry.entity_id, stateObj: hass.states[entry.entity_id] }))
    .filter(({ stateObj }) => {
      if (!stateObj) return false;
      if (stateObj.attributes?.unit_of_measurement === '%') return true;
      // unavailable sensors may have their unit stripped — keep them and let the name match decide
      return stateObj.state === 'unavailable' || stateObj.state === 'unknown';
    })
    .filter(({ entityId: id, stateObj }) => !NON_LEVEL_WORDS.test(candidateName(id, stateObj)))
    .sort((a, b) => a.entityId.localeCompare(b.entityId));

  const result: Partial<Record<TonerColor, string>> = {};
  const used = new Set<string>();
  for (const color of TONER_COLORS) {
    // Among the sensors matching the color, prefer an explicit "…level" one; ties keep the alphabetical order.
    let match: { entityId: string; score: number } | undefined;
    for (const { entityId: id, stateObj } of candidates) {
      if (used.has(id)) continue;
      const name = candidateName(id, stateObj);
      if (!COLOR_WORDS[color].some((word) => name.includes(word))) continue;
      const score = LEVEL_SUFFIX.test(id) || LEVEL_SUFFIX.test((stateObj?.attributes?.friendly_name ?? '').toLowerCase()) ? 1 : 0;
      if (!match || score > match.score) match = { entityId: id, score };
    }
    if (match) {
      result[color] = match.entityId;
      used.add(match.entityId);
    }
  }
  return result;
}

/** Sensors on a printer device that carry a color word but are not a fill level (e.g. HP "black pages remaining"). */
const NON_LEVEL_WORDS = /pages|printed|remaining|jam|count/;
const LEVEL_SUFFIX = /level$/;

function candidateName(entityId: string, stateObj: HassEntity | undefined): string {
  return `${stateObj?.attributes?.friendly_name ?? ''} ${entityId}`.toLowerCase();
}

/**
 * Resolve the toner level source for every color, in precedence order:
 * explicit `<color>_entity` from the config, `<color>_level` attribute on the
 * tile entity (the original contract), auto-discovered device sensor.
 */
export function resolveTonerSources(hass: HomeAssistant, entityId: string | undefined, config: Partial<PrinterTonerLevelFeatureConfig> | undefined): Partial<Record<TonerColor, TonerSource>> {
  const stateObj = entityId ? hass.states[entityId] : undefined;
  const auto = autoDiscoverTonerEntities(hass, entityId);

  const sources: Partial<Record<TonerColor, TonerSource>> = {};
  for (const color of TONER_COLORS) {
    const manualEntity = config?.[`${color}_entity`];
    if (manualEntity) {
      sources[color] = entitySource(hass, color, manualEntity, 'manual');
      continue;
    }
    const attrLevel = stateObj?.attributes?.[color + '_level'];
    if (typeof attrLevel === 'number') {
      sources[color] = { color, origin: 'attribute', level: attrLevel };
      continue;
    }
    const autoEntity = auto[color];
    if (autoEntity) {
      sources[color] = entitySource(hass, color, autoEntity, 'auto');
    }
  }
  return sources;
}

function entitySource(hass: HomeAssistant, color: TonerColor, entityId: string, origin: TonerOrigin): TonerSource {
  const value = Number(hass.states[entityId]?.state);
  // Out-of-range values (e.g. -1/-2 "unknown" codes some printers report) are treated like an unavailable sensor.
  return { color, origin, entityId, level: Number.isFinite(value) && value >= 0 && value <= 100 ? value : undefined };
}
