'use strict';

const crypto = require('crypto');

// mulberry32: small, fast, seedable PRNG. Returns floats in [0, 1).
function seededRng(seed) {
  let a = seed >>> 0;
  return function rng() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Unpredictable RNG for real games (uses the OS crypto source).
function secureRng() {
  const buf = new Uint32Array(1);
  return function rng() {
    crypto.getRandomValues(buf);
    return buf[0] / 4294967296;
  };
}

function randInt(rng, n) {
  return Math.floor(rng() * n);
}

// Fisher-Yates shuffle, in place.
function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randInt(rng, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

module.exports = { seededRng, secureRng, randInt, shuffleInPlace };
