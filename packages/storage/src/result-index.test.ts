import { expect, it } from 'vitest';
import type { AgentSessionId } from '@saturn-universe/core';
import { Sqlite } from './driver.js';
import { initializeDatabaseSchema } from './database-schema.js';
import { createProjectionReaders } from './queries.js';

it('seeks through superseded results with the same order sequence, without shifting pages after new calls', () => {
  const db = new Sqlite(':memory:');
  try {
    // Exercise the production indexes and decoded views with only the two projections populated.
    db.pragma('foreign_keys = OFF');
    db.transaction(() => initializeDatabaseSchema(db, () => {}))();
    const message = db.prepare(`INSERT INTO session_messages
    (generation,message_id,agent_session_id,run_id,turn_id,role,source_event_id,order_seq,order_part,active,superseded_by,message_json)
    VALUES(1,?,'a','r','t','tool','event',7,?,0,'compacted','{}')`);
    const call = db.prepare(`INSERT INTO tool_calls
     (generation,tool_call_id,agent_session_id,run_id,turn_id,assistant_message_id,provider_call_id,call_index,execution_key,policy_version,status,call_json,result_message_id,result_json)
     VALUES(1,?,'a','r','t','m',?,?,?,'p','settled',?,?,'{}')`);
    function add(i: number) {
      const id = 'call-' + i;
      message.run(id, i);
      call.run(
        id,
        id,
        i,
        id,
        JSON.stringify({ toolName: 'read_file', arguments: { value: { path: 'dir/' + i } } }),
        id,
      );
    }
    for (let i = 1; i <= 514; i++) add(i);
    const reader = createProjectionReaders(db, () => ({ state: {} as never, generation: 1 }));
    function page(cursor?: string) {
      const [, seq, part] = cursor?.split(':') ?? [];
      return reader.resultIndex(
        'a' as AgentSessionId,
        Number(seq ?? Number.MAX_SAFE_INTEGER),
        Number(part ?? Number.MAX_SAFE_INTEGER),
      );
    }
    const first = page();
    expect(first.entries).toHaveLength(512);
    expect(first.entries[0]).toMatchObject({ id: 'call-514', path: 'dir/514' });
    add(515);
    expect(page(first.anchor)).toEqual(first);
    const second = page(first.next);
    expect(second.entries.map((e) => e.id)).toEqual(['call-2', 'call-1']);
    expect(second.next).toBeUndefined();
  } finally {
    db.close();
  }
});
