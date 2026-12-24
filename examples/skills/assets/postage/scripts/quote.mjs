import process from 'node:process';
import console from 'node:console';
import { readFile } from 'node:fs/promises';

const weight = Number(process.argv[2]);
if (!Number.isFinite(weight) || weight <= 0 || weight > 25)
  throw new Error('Expected a weight above zero and at most 25 kg.');
const rates = JSON.parse(await readFile('assets/rates.json', 'utf8'));
const kg = Math.ceil(weight);
const cents = rates.base + kg * rates.per_kg;
console.log(
  'Shipping quote - USD ' +
    (cents / 100).toFixed(2) +
    ' for ' +
    kg +
    ' billable kg',
);
