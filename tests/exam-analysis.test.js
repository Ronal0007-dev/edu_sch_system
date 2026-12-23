"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const models = require("../models");
const router = require("../routes/teacher");

const handler = router.stack.find((layer) =>
  layer.route && layer.route.path === "/exam-analysis"
).route.stack[0].handle;

const departmentClasses = [
  { id: 1, name: "Stage 1", department: { code: "Primary" }, streams: [{ id: 11, name: "A" }] },
  { id: 2, name: "Stage 2", department: { code: "Primary" }, streams: [{ id: 21, name: "B" }, { id: 22, name: "C" }] },
];

function setup(t, teacher, query = {}) {
  const calls = { students: [], marks: [], classes: [] };
  t.mock.method(models.AcademicYear, "findOne", async () => ({ name: "2026", terms: [{ name: "Term 1" }] }));
  t.mock.method(models.AcademicYear, "findAll", async () => []);
  t.mock.method(models.Class, "findAll", async (options) => {
    calls.classes.push(options);
    return departmentClasses.map((cls) => ({ toJSON: () => cls }));
  });
  t.mock.method(models.Student, "findAll", async (options) => {
    calls.students.push(options.where);
    return [{ id: 101 }, { id: 102 }];
  });
  t.mock.method(models.Mark, "findAll", async (options) => {
    calls.marks.push(options.where);
    return [{ toJSON: () => ({ subjectId: 1, subject: { name: "Math" }, finalExam: 30 }) }];
  });
  const req = { session: { teacher }, query, flash: () => [] };
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    render(view, locals) { this.view = view; this.locals = locals; return this; },
    send(message) { this.message = message; return this; },
  };
  return { req, res, calls };
}

test("academician sees unassigned department classes and all their streams", async (t) => {
  const { req, res, calls } = setup(t, { id: 9, role: "academician", departmentId: 3 }, { classId: "2" });
  t.mock.method(models.TeacherClass, "findAll", async () => { throw new Error("Teaching assignments must not filter academicians"); });
  await handler(req, res);
  assert.equal(calls.classes[0].where.departmentId, 3);
  assert.deepEqual(res.locals.classes.map((cls) => cls.id), [1, 2]);
  assert.deepEqual(res.locals.classStreamMap["2"].map((stream) => stream.id), ["21", "22"]);
  assert.equal(calls.students[0].classId, 2);
  assert.equal(calls.students[0].streamId, undefined);
  assert.deepEqual(calls.marks[0].studentId, [101, 102]);
  assert.equal(res.locals.analysisData.subjects[0].total, 1);
});

test("academician can select a department stream but not a different class or stream", async (t) => {
  const teacher = { id: 9, role: "academician", departmentId: 3 };
  const selected = setup(t, teacher, { classId: "2", streamId: "22" });
  await handler(selected.req, selected.res);
  assert.equal(selected.calls.students[0].streamId, 22);

  selected.req.query = { classId: "99" };
  await handler(selected.req, selected.res);
  assert.equal(selected.res.statusCode, 403);
  assert.equal(selected.calls.students.length, 1);

  selected.req.query = { classId: "2", streamId: "11" };
  await handler(selected.req, selected.res);
  assert.equal(selected.res.statusCode, 400);
  assert.equal(selected.calls.students.length, 1);
});

test("academician without a department is denied", async (t) => {
  const { req, res, calls } = setup(t, { id: 9, role: "academician", departmentId: null });
  await handler(req, res);
  assert.equal(res.statusCode, 403);
  assert.equal(calls.classes.length, 0);
});

test("ordinary teacher retains assignment-based class and stream selection", async (t) => {
  const { req, res, calls } = setup(t, { id: 9, role: "teacher", departmentId: 3 }, { classId: "1" });
  t.mock.method(models.TeacherClass, "findAll", async (options) => {
    if (options.include) {
      return [{ class: { id: 1, toJSON: () => departmentClasses[0] }, stream: { id: 11, name: "A" } }];
    }
    return [{ streamId: 11 }];
  });
  await handler(req, res);
  assert.equal(calls.classes.length, 0);
  assert.deepEqual(res.locals.classes.map((cls) => cls.id), [1]);
  assert.equal(calls.students[0].streamId, 11);
});
