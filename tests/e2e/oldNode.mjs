// TEST-ONLY: lets the tests run on a Node.js older than `engines` allows (doctor refuses it, as it should).
/* global process */
Object.defineProperty(process.versions, 'node', { value: '22.18.0' });
