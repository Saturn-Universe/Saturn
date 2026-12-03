import { expect, it } from 'vitest';
import { Sqlite } from './driver.js';
import { createProjectionPayloadWriter } from './projection-payload.js';

it('uses the event path directly and keeps rolled-back source references out of later writes', () => {
  const db = new Sqlite(':memory:');
  try {
    db.exec(`CREATE TABLE projection_payload_sources (hash BLOB PRIMARY KEY, position INTEGER, path TEXT);
      CREATE VIEW events_decoded AS SELECT 'payload decoding must not run' AS payload_json;`);
    const request = { content: 'large body '.repeat(200) };
    const written = createProjectionPayloadWriter(db);
    db.transaction(() => {
      written.index(1n, 'model.requested', { request });
      expect(written.store(request)).toBe('["1","request"]');
    })();
    // A cold writer can resolve the persisted source without loading the event.
    expect(createProjectionPayloadWriter(db).store({ ...request })).toBe('["1","request"]');
    written.publish();

    const aborted = createProjectionPayloadWriter(db);
    const call = { arguments: 'large arguments '.repeat(200) };
    expect(() =>
      db.transaction(() => {
        aborted.index(2n, 'tool.call.requested', { call });
        expect(aborted.store(call)).toBe('["2","call"]');
        throw new Error('rollback');
      })(),
    ).toThrow('rollback');
    const retry = createProjectionPayloadWriter(db);
    db.transaction(() => {
      retry.index(3n, 'tool.call.requested', { call });
      expect(retry.store({ ...call })).toBe('["3","call"]');
    })();
    retry.publish();
    expect(createProjectionPayloadWriter(db).store(call)).toBe('["3","call"]');
  } finally {
    db.close();
  }
});
