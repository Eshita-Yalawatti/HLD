'use strict';

/**
 * Every query and prefix goes through here first. Lower-casing and trimming
 * make matching case-insensitive and tolerant of stray spaces, so "  iPhone "
 * and "iphone" land on the same database row and the same cache key.
 */
function normalize(input) {
  if (input == null) return '';
  return String(input).trim().toLowerCase();
}

module.exports = { normalize };
