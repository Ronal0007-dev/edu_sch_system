"use strict";

const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const https = require("node:https");
const { test } = require("node:test");
const pug = require("pug");
const models = require("../models");
const router = require("../routes/teacher");

const handler = router.stack.find((layer) =>
  layer.route && layer.route.path === "/dashboard"
).route.stack[0].handle;

function setup(t, role, departmentId) {
  const teacher = { id: 9, role, departmentId, fullName: "Staff Member" };
  const calls = { classes: [], counts: [] };
  t.mock.method(models.Teacher, "findById", async () => ({ toJSON: () => teacher }));
  t.mock.method(models.Class, "findAll", async (options) => {
    calls.classes.push(options);
    return [{ id: 1, name: "Stage 1" }, { id: 2, name: "Stage 2" }];
  });
  t.mock.method(models.Student, "count", async (options) => {
    calls.counts.push(options);
    return [{ classId: 1, count: "12" }];
  });
  t.mock.method(models.TeacherClass, "findAll", async () => []);
  t.mock.method(models.TeacherSubject, "findAll", async () => []);
  t.mock.method(models.PublicHoliday, "findOne", async () => null);
  t.mock.method(models.AcademicYear, "findOne", async () => null);
  t.mock.method(models.Attendance, "findAndCountAll", async () => ({ count: 0, rows: [] }));
  t.mock.method(https, "get", (url, options, callback) => {
    const request = new EventEmitter();
    process.nextTick(() => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.setEncoding = () => {};
      callback(response);
      response.emit("data", JSON.stringify([{ q: "Keep going", a: "Teacher" }]));
      response.emit("end");
    });
    return request;
  });
  const req = { session: { teacher }, query: {}, flash: () => [] };
  const res = {
    render(view, locals) { this.view = view; this.locals = locals; return this; },
  };
  return { req, res, calls };
}

for (const role of ["head_of_department", "academician"]) {
  test(`${role} dashboard counts active students in every department class`, async (t) => {
    const { req, res, calls } = setup(t, role, 3);
    await handler(req, res);
    assert.equal(calls.classes[0].where.departmentId, 3);
    assert.deepEqual(calls.counts[0].where, {
      isActive: true,
      status: "Active",
      classId: { $in: [1, 2] },
    });
    assert.deepEqual(res.locals.departmentClassCounts, [
      { id: 1, name: "Stage 1", studentCount: 12 },
      { id: 2, name: "Stage 2", studentCount: 0 },
    ]);
    const html = pug.renderFile("views/teacher/dashboard.pug", {
      ...res.locals,
      canManageYear11Electives: false,
    });
    assert.match(html, /Students by Class/);
    assert.match(html, /Stage 1<\/span>[\s\S]*?department-class-count">12<\/span>/);
    assert.match(html, /Stage 2<\/span>[\s\S]*?department-class-count">0<\/span>/);
    assert.match(html, /12<\/span><span>active students across 2 classes/);
  });
}

test("staff without a department see a warning instead of unrestricted totals", async (t) => {
  const { req, res, calls } = setup(t, "academician", null);
  await handler(req, res);
  assert.equal(calls.classes.length, 0);
  assert.equal(calls.counts.length, 0);
  const html = pug.renderFile("views/teacher/dashboard.pug", {
    ...res.locals,
    canManageYear11Electives: false,
  });
  assert.match(html, /must be assigned to a department/);
});

test("ordinary teachers do not receive department class totals", async (t) => {
  const { req, res, calls } = setup(t, "teacher", 3);
  await handler(req, res);
  assert.equal(calls.classes.length, 0);
  assert.equal(calls.counts.length, 0);
  const html = pug.renderFile("views/teacher/dashboard.pug", {
    ...res.locals,
    canManageYear11Electives: false,
  });
  assert.doesNotMatch(html, /Students by Class/);
});
