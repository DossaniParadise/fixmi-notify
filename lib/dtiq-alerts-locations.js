/**
 * DTiQ 360iQ location name  →  FixMi store number
 *
 * Used by lib/dtiq-alerts.js. You only need a line here when a 360iQ
 * location name has no store number in it, or its number doesn't match the
 * FixMi store's number. Everything else is matched automatically by the
 * number in the name ("BK - 25290 (Jacksonville)" → store 25290).
 *
 * If an alert can't be matched, IT gets an email titled
 * "[360iQ alert not filed] …" naming the location to add here.
 *
 * Format:  "<location exactly as 360iQ writes it>": "<FixMi store number>",
 */
module.exports = {
  // "Tortas - D.F.": "",              ← fill in Tortas' FixMi store number if it has one
  // "Scarborough Car Wash": "",
  // "Scarborough Travel Stop": "",
};
