// Lettura di una TRFN dalle tabelle di metadati (bw_read_metadata_tables, TRFN), offline:
// un client finto risponde alle SELECT con XML DataPreview. Nessun contatto con SAP.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { bwReadMetadataTables } from '../dist/tools/metadata_tables.js';

const TRAN = 'TRAN1';
const HEADER = {
  TRANID: TRAN, OBJSTAT: 'ACT', TRANPROG: 'GP1', SOURCETYPE: 'ADSO', SOURCENAME: 'SRC',
  TARGETTYPE: 'ADSO', TARGETNAME: 'TGT', GLBCODE: 'G1', GLBCODE2: 'G2',
  STARTROUTINE: 'S1', ENDROUTINE: 'E1', EXPERT: '',
};

function escape(v) {
  return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** Righe → XML colonnare come lo restituisce /sap/bc/adt/datapreview/freestyle. */
function toXml(rows) {
  const names = rows.length ? Object.keys(rows[0]) : [];
  const cols = names.map((n) =>
    `<dataPreview:columns><dataPreview:metadata dataPreview:name="${n}"/><dataPreview:dataSet>` +
    rows.map((r) => (r[n] === '' ? '<dataPreview:data/>' : `<dataPreview:data>${escape(r[n])}</dataPreview:data>`)).join('') +
    `</dataPreview:dataSet></dataPreview:columns>`);
  return `<dataPreview:tableData>${cols.join('')}</dataPreview:tableData>`;
}

/** Client finto: `answer(sql)` restituisce righe o lancia; registra le SELECT viste. */
function fakeClient(answer) {
  const seen = [];
  return {
    seen,
    async getCsrfToken() { return 'tok'; },
    clearCsrfToken() {},
    async rawPost(_path, sql) {
      seen.push(sql);
      return { body: toXml(answer(sql) ?? []) };
    },
  };
}

function common(sql) {
  if (/FROM rstran WHERE/i.test(sql)) return [HEADER];
  return undefined;
}

test('BW/4HANA: sorgente da RSTRANSTEPROUT-CODE, RSAABAP non serve', async () => {
  const client = fakeClient((sql) => {
    if (/FROM rstransteprout/i.test(sql)) {
      return [
        { RULEID: '0', STEPID: '1', KIND: 'GLOBAL', CODEID: 'G1', CODE: 'DATA: GV TYPE I.' },
        { RULEID: '0', STEPID: '2', KIND: 'GLOBAL', CODEID: 'G2', CODE: '... "insert your code here' },
        { RULEID: '4', STEPID: '1', KIND: 'START', CODEID: 'S1', CODE: 'METHOD GLOBAL_START.\r\n  SELECT 1.\r\nENDMETHOD.' },
        { RULEID: '5', STEPID: '1', KIND: 'END', CODEID: 'E1', CODE: 'METHOD GLOBAL_END.\r\nENDMETHOD.' },
      ];
    }
    if (/FROM rsaabap/i.test(sql)) return [];
    return common(sql);
  });
  const out = await bwReadMetadataTables(client, 'TRFN', TRAN);
  assert.match(out, /startRoutine: \(code id S1\)\n {6}METHOD GLOBAL_START\.\n {8}SELECT 1\.\n {6}ENDMETHOD\./);
  assert.match(out, /endRoutine: \(code id E1\)\n {6}METHOD GLOBAL_END\./);
  assert.match(out, /globalPart: \(code id G1\)\n {6}DATA: GV TYPE I\./);
  assert.match(out, /globalPart2: \(none\)/);
  assert.doesNotMatch(out, /\r/);
  assert.doesNotMatch(out, /GLOBAL \(rule/);
  assert.ok(!client.seen.some((s) => /rsaabap/i.test(s)), 'RSAABAP letta inutilmente');
});

test('BW 7.5: niente colonna CODE, sorgente da RSAABAP anche sotto OBJVERS M; vuoto dichiarato', async () => {
  const client = fakeClient((sql) => {
    if (/FROM rstransteprout/i.test(sql)) {
      if (/\bcode\b/i.test(sql)) throw new Error('HTTP 400: unknown column CODE');
      return [
        { RULEID: '4', STEPID: '1', KIND: 'START', CODEID: 'S1' },
        { RULEID: '7', STEPID: '1', KIND: 'ROUTINE', CODEID: 'F1' },
      ];
    }
    if (/FROM rsaabap/i.test(sql)) {
      assert.doesNotMatch(sql, /objvers\s*=/i);
      if (/'S1'/.test(sql)) {
        return [
          { OBJVERS: 'M', LINE_NO: '000002', LINE: '  RESULT = 1.' },
          { OBJVERS: 'M', LINE_NO: '000001', LINE: '* body' },
          { OBJVERS: 'D', LINE_NO: '000001', LINE: 'delivered' },
        ];
      }
      return []; // G1, G2, E1, F1: nessuna riga
    }
    return common(sql);
  });
  const out = await bwReadMetadataTables(client, 'TRFN', TRAN);
  assert.match(out, /startRoutine: \(code id S1\)\n {6}\* body\n {8}RESULT = 1\./);
  assert.doesNotMatch(out, /delivered/);
  const none = '(no source lines found in RSTRANSTEPROUT-CODE or RSAABAP)';
  assert.ok(out.includes(`endRoutine: (code id E1)\n      ${none}`), out);
  assert.ok(out.includes(`globalPart: (code id G1)\n      ${none}`), out);
  assert.ok(out.includes(`ROUTINE (rule 7, step 1, code id F1):\n      ${none}`), out);
});
