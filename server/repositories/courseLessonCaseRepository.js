// 课时关联证券研究与模拟课堂案例仓储（Item 26）
'use strict';

const { pool } = require('../db/connection');

function executorOf(tx) {
  if (!tx) return (sql, params) => pool.query(sql, params);
  return (sql, params) => tx.query(sql, params);
}

async function listCaseLinksByLesson(lessonId, tx) {
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT l.id::text AS id,
            l.lesson_id::text AS lesson_id,
            l.sort_order,
            l.kind,
            l.instrument_id::text AS instrument_id,
            l.classroom_id::text AS classroom_id,
            l.as_of_date::text AS as_of_date,
            l.label,
            i.canonical_code,
            i.name AS security_name,
            i.market AS security_market,
            i.asset_class,
            c.title AS classroom_title,
            c.mode AS classroom_mode,
            c.status AS classroom_status,
            c.blind_mode AS classroom_blind_mode,
            c.identity_revealed AS classroom_identity_revealed
       FROM public.course_lesson_case_links l
       LEFT JOIN core.instruments i ON i.instrument_id = l.instrument_id
       LEFT JOIN public.classroom_classrooms c ON c.classroom_id = l.classroom_id
      WHERE l.lesson_id = $1::bigint
      ORDER BY l.sort_order ASC, l.id ASC`,
    [String(lessonId)]
  );
  return rows;
}

async function findInstrumentsByIds(ids, tx) {
  const list = Array.from(new Set((ids || []).map(v => String(v || '').trim()).filter(v => /^\d+$/.test(v))));
  if (!list.length) return [];
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT instrument_id::text AS instrument_id, canonical_code, name, market
       FROM core.instruments
      WHERE instrument_id = ANY($1::bigint[])`,
    [list]
  );
  return rows;
}

async function findClassroomsByIds(ids, tx) {
  const list = Array.from(new Set((ids || []).map(v => String(v || '').trim()).filter(v => /^\d+$/.test(v))));
  if (!list.length) return [];
  const exec = executorOf(tx);
  const { rows } = await exec(
    `SELECT classroom_id::text AS classroom_id, title, mode, status, blind_mode, identity_revealed,
            owner_subject_id, created_by_subject_id
       FROM public.classroom_classrooms
      WHERE classroom_id = ANY($1::bigint[])`,
    [list]
  );
  return rows;
}

async function replaceCaseLinksForLesson(lessonId, links, tx) {
  const exec = executorOf(tx);
  await exec(`DELETE FROM public.course_lesson_case_links WHERE lesson_id = $1::bigint`, [String(lessonId)]);
  for (let i = 0; i < links.length; i += 1) {
    const item = links[i];
    await exec(
      `INSERT INTO public.course_lesson_case_links
         (lesson_id, sort_order, kind, instrument_id, classroom_id, as_of_date, label)
       VALUES ($1::bigint, $2, $3, $4::bigint, $5::bigint, $6::date, $7)`,
      [
        String(lessonId),
        item.sortOrder,
        item.kind,
        item.kind === 'security' ? String(item.instrumentId) : null,
        item.kind === 'classroom' ? String(item.classroomId) : null,
        item.asOfDate || null,
        item.label || '',
      ]
    );
  }
  return listCaseLinksByLesson(lessonId, tx);
}

module.exports = {
  listCaseLinksByLesson,
  findInstrumentsByIds,
  findClassroomsByIds,
  replaceCaseLinksForLesson,
};
