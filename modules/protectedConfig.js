'use strict';
/**
 * Settings that /api/settings must never write, whoever is signed in.
 *
 * That route takes any key, because Settings sends dozens of them. These are
 * the ones with their own, stricter route, where the admin password is asked
 * for again or where only the server may decide:
 *
 *   device_writes_*      Allow device changes / expert register writes
 *                        (/api/controls/switches, behind the unlock)
 *   setup_*              first-run state: setup completion, "password set"
 *   update_*             update state and automatic installation
 *   two_step*            two-step sign-in
 *   session*, encryption*   the keys sessions and secrets rest on
 *   cloudflare_tunnel, tailscale*, remote_*   remote access (/api/remote)
 *   savings_frozen*      how far finished days are counted (modules/solarValue.js); only the server moves it
 *   cloud_backup*        remote backup settings and status (/api/cloud-backup)
 *   ha_discovery         Home Assistant discovery settings (/api/ha-discovery); holds a broker password
 *   influx_*             InfluxDB connection, mapping and state (/api/influx); the connection holds a token or password
 *   dashboard_drafts, dashboard_history   dashboard drafts and kept versions (API v1, modules/dashboardDrafts.js)
 *   hardware_card_public   whether visitors may see the Hardware and software card (/api/hardware, modules/hardwareInfo.js)
 *   sun_cards_public   whether visitors may see the Sun tracker and Sky map cards (/api/sun, modules/sunCards.js)
 *   equipment_settings   the Equipment card's typed details and who may see it (/api/equipment, modules/equipment.js)
 *
 * Keys ending in _token, _password or _secret, and notification_*, are
 * refused by the route itself.
 *
 * @module modules/protectedConfig
 */
const PROTECTED = [
  /^device_writes_/i, /^setup_/i, /^update_/i, /^two_step/i,
  /^session/i, /^encryption/i, /^cloudflare_tunnel$/i, /^tailscale/i, /^remote_/i,
  /^savings_frozen/i, /^cloud_backup/i, /^ha_discovery/i, /^influx_/i, /^dashboard_(drafts|history)$/i, /^equipment_settings$/i, /^hardware_card_public$/i, /^sun_cards_public$/i
];

function isProtectedKey(key) {
  return PROTECTED.some(pattern => pattern.test(String(key)));
}

module.exports = { isProtectedKey };
