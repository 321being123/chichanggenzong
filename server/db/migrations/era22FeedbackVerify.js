// 241：反馈验收通过记录（线上反馈 #133；随主线 0.9.6.0–0.9.6.4 占用 222–240 后顺延）。
// 仅记录已实施反馈的验收时间与验收人，不改变 status CHECK 约束与 feedbacks_implemented_pairing 约束；
// 删号时 verified_by 置空，不级联删除反馈记录。
async function migration241FeedbackVerification(pool) {
  await pool.query(`
    ALTER TABLE public.feedbacks
      ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ,
      ADD COLUMN IF NOT EXISTS verified_by TEXT REFERENCES public.users(username) ON DELETE SET NULL;
  `);
}

module.exports = { migration241FeedbackVerification };
