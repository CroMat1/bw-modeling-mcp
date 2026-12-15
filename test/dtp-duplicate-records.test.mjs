// "Handle Duplicate Record Keys" di una DTP verso un'InfoObject (bw_update_dtp handle_duplicate_records).
// Forma dell'XML letta dal vivo su BW bridge il 15/12/2026: acceso,
//   <target type="IOBJT" …><infoObjectMasterData handleDuplicateRecords="true"/></target>
// spento, <target … /> senza figlio. Valori ammessi: <admissibleAttributes attribute="IOBJ_HANDLE_DUPREC">.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { setHandleDuplicateRecords } = await import(pathToFileURL(path.join(root, 'dist', 'tools', 'dtp.js')).href);

const admissible = (values) =>
  `<admissibleAttributes attribute="IOBJ_HANDLE_DUPREC">${values.map((v) => (v ? `<value>${v}</value>` : '<value/>')).join('')}</admissibleAttributes>`;

const dtp = ({ target, extra = '', adm = admissible(['', 'X']) }) =>
  `<?xml version="1.0" encoding="utf-8"?><dtpa:dataTransferProcess name="DTP_X" description="d">` +
  `<source type="RSDS" name="ZDS"/>${target}${extra}<extractionSettings extractionMode="F"/>${adm}</dtpa:dataTransferProcess>`;

const OFF = '<target type="IOBJA" name="ZIOBJ" description="d" tlogo="IOBJ" reference="iobj:Characteristic ZIOBJ.iobj#//"/>';
const ON = '<target type="IOBJT" name="ZIOBJ" description="d" tlogo="IOBJ" reference="r"><infoObjectMasterData handleDuplicateRecords="true"/></target>';

test('acceso su un target senza figlio: aggiunge infoObjectMasterData dentro target', () => {
  const out = setHandleDuplicateRecords(dtp({ target: OFF }), true, 'DTP_X');
  assert.match(out, /<target type="IOBJA" name="ZIOBJ"[^>]*reference="iobj:Characteristic ZIOBJ.iobj#\/\/"><infoObjectMasterData handleDuplicateRecords="true"\/><\/target>/);
  assert.equal((out.match(/<target\b/g) ?? []).length, 1);
});

test('spento: toglie l\'attributo (il server lo omette quando e\' spento)', () => {
  const out = setHandleDuplicateRecords(dtp({ target: ON }), false, 'DTP_X');
  assert.doesNotMatch(out, /handleDuplicateRecords/);
  assert.match(out, /<infoObjectMasterData\/><\/target>/);
});

test('spento su un target gia\' spento: documento invariato', () => {
  const xml = dtp({ target: OFF });
  assert.equal(setHandleDuplicateRecords(xml, false, 'DTP_X'), xml);
});

test('acceso su un elemento che ha altre impostazioni: le tiene', () => {
  const target = '<target type="IOBJA" name="ZIOBJ"><infoObjectMasterData insertOnly="true"/></target>';
  const out = setHandleDuplicateRecords(dtp({ target }), true, 'DTP_X');
  assert.match(out, /<infoObjectMasterData insertOnly="true" handleDuplicateRecords="true"\/>/);
  const back = setHandleDuplicateRecords(out, false, 'DTP_X');
  assert.match(back, /<infoObjectMasterData insertOnly="true"\/>/);
});

test('acceso gia\' acceso: un solo attributo', () => {
  const out = setHandleDuplicateRecords(dtp({ target: ON }), true, 'DTP_X');
  assert.equal((out.match(/handleDuplicateRecords=/g) ?? []).length, 1);
});

test('valore non ammesso dal server: rifiutato prima di scrivere', () => {
  assert.throws(
    () => setHandleDuplicateRecords(dtp({ target: OFF, adm: admissible(['']) }), true, 'DTP_X'),
    /handle_duplicate_records true is not admissible.*IOBJ_HANDLE_DUPREC|handle duplicate record keys/,
  );
});

test('DTP verso un aDSO: rifiutato, il flag vale solo verso un\'InfoObject', () => {
  const target = '<target type="ADSO" name="ZADSO"><dataStoreObject/></target>';
  assert.throws(
    () => setHandleDuplicateRecords(dtp({ target, adm: '' }), true, 'DTP_X'),
    /only to a DTP into an InfoObject.*ADSO/,
  );
});
