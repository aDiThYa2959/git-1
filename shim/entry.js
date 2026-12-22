require('./runtime');
const main = require('../src/main.js');
globalThis.__driftTest = main.__test;
