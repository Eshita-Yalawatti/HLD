'use strict';

const crypto = require('crypto');

/**
 * Consistent-hash ring.
 *
 * Every cache node is placed at many points ("virtual nodes") around a circle
 * of size 2^32. To find the node that owns a key, we hash the key to a point on
 * the circle and walk clockwise to the first virtual node we meet.
 *
 * Why not a plain `hash(key) % N`? Because changing N (adding or removing a
 * node) reshuffles almost every key. With the ring, adding/removing a node only
 * moves the keys that sit in that node's arc -- roughly 1/N of them. Virtual
 * nodes are what keep the arcs evenly sized so no single node gets overloaded.
 */

// Take the first 4 bytes of an MD5 digest as an unsigned 32-bit integer. That
// gives us a deterministic point on the 0 .. 2^32 ring for any string.
function hash32(str) {
  return crypto.createHash('md5').update(String(str)).digest().readUInt32BE(0);
}

class HashRing {
  constructor(nodeIds = [], vnodes = 100) {
    this.vnodes = vnodes;
    this.ring = []; // sorted list of { point, nodeId }
    this.nodes = new Set();
    for (const id of nodeIds) this.addNode(id);
  }

  addNode(id) {
    if (this.nodes.has(id)) return;
    this.nodes.add(id);
    for (let i = 0; i < this.vnodes; i++) {
      this.ring.push({ point: hash32(`${id}#${i}`), nodeId: id });
    }
    this.ring.sort((a, b) => a.point - b.point);
  }

  removeNode(id) {
    if (!this.nodes.has(id)) return;
    this.nodes.delete(id);
    this.ring = this.ring.filter((e) => e.nodeId !== id);
  }

  /**
   * Owner of a key: binary-search for the first virtual node whose point is
   * >= hash(key). If the key hashes past the last point, it wraps to the first.
   */
  getNode(key) {
    if (this.ring.length === 0) return null;
    const h = hash32(key);
    if (h > this.ring[this.ring.length - 1].point) return this.ring[0].nodeId;

    let lo = 0;
    let hi = this.ring.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.ring[mid].point >= h) hi = mid;
      else lo = mid + 1;
    }
    return this.ring[lo].nodeId;
  }

  // How many virtual nodes each physical node contributes -- useful to show the
  // load is spread evenly.
  vnodeCounts() {
    const counts = {};
    for (const e of this.ring) counts[e.nodeId] = (counts[e.nodeId] || 0) + 1;
    return counts;
  }

  nodeIds() {
    return [...this.nodes];
  }
}

module.exports = { HashRing, hash32 };
