const express = require("express");
const router = express.Router();
const moment = require("moment");
const https = require("https");
//const {Op} = require("sequelize")
const {
  requireTeacher
} = require("../middleware/auth");
const {
  calculateScore,
  getGrade,
  getRemark,
  getPrimaryExamGrade,
  primaryExamPassed,
  secondaryExamPassed,
  buildExamAnalysis,
  isArtDesignSubject,
  isArtDesignSenior,
  isArtDesignJunior,
  isArtDesignPrimary,
  isPrimaryClass,
  isStage12PrimaryFinalReportClass,
  isStage12PrimaryFinalReportSubject,
  calculateArtScore,
  calculateArtJuniorScore,
  calculatePrimaryScore,
  getPrimaryCAGrade,
  parseScoreInput,
  artGrade,
  ART_MAX,
  getSecondaryJuniorRemark,
  getSecondarySeniorRemark,
} = require("../utils/grading");
const {
  filterMarksForStudent,
  filterStudentsForSubject
} = require("../utils/electives");
const {
  AcademicYear,
  Term,
  Department,
  Teacher,
  Class,
  Student,
  Stream,
  Subject,
  Attendance,
  Mark,
  TeacherClass,
  TeacherSubject,
  PublicHoliday,
  ReportComment,
  Timetable,
  SubstituteRequest,
  ReportAccessRequest,
} = require("../models");

router.use(requireTeacher);

let inspirationalQuoteCache = null;
let inspirationalQuotePromise = null;
let nextQuoteFetchAt = 0;
const fallbackTeacherMessages = [
  "Your patience and dedication help every learner take their next step.",
  "The care you bring to teaching can make a lasting difference.",
  "Every lesson is an opportunity to help someone discover what they can do."
];

function getTeacherGreeting(hour) {
  if (hour < 12) return { text: "Good morning", className: "morning" };
  if (hour < 17) return { text: "Good afternoon", className: "afternoon" };
  return { text: "Good evening", className: "evening" };
}

function getFallbackTeacherMessage() {
  return {
    text: fallbackTeacherMessages[Math.floor(Math.random() * fallbackTeacherMessages.length)],
    author: "",
    source: ""
  };
}

function fetchInspirationalQuote() {
  return new Promise((resolve, reject) => {
    const request = https.get("https://zenquotes.io/api/random", { timeout: 1800 }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 16000) request.destroy(new Error("Quote response was too large."));
      });
      response.on("end", () => {
        if (response.statusCode !== 200) {
          return reject(new Error(`Quote service returned HTTP ${response.statusCode}.`));
        }
        try {
          const [quote] = JSON.parse(body);
          if (!quote || typeof quote.q !== "string" || !quote.q.trim()) {
            return reject(new Error("Quote service returned an invalid response."));
          }
          resolve({
            text: quote.q.trim(),
            author: typeof quote.a === "string" ? quote.a.trim() : "",
            source: "https://zenquotes.io/"
          });
        } catch (error) {
          reject(new Error(`Could not read quote response: ${error.message}`));
        }
      });
    });
    request.on("timeout", () => request.destroy(new Error("Quote service request timed out.")));
    request.on("error", reject);
  });
}

async function getInspirationalTeacherMessage() {
  if (inspirationalQuoteCache) return inspirationalQuoteCache;
  if (inspirationalQuotePromise) return inspirationalQuotePromise;
  if (Date.now() < nextQuoteFetchAt) return getFallbackTeacherMessage();

  nextQuoteFetchAt = Date.now() + 6 * 60 * 60 * 1000;
  inspirationalQuotePromise = fetchInspirationalQuote()
    .then((quote) => {
      inspirationalQuoteCache = quote;
      return quote;
    })
    .catch((error) => {
      console.warn("Could not load an online teacher encouragement quote:", error.message);
      return getFallbackTeacherMessage();
    })
    .finally(() => {
      inspirationalQuotePromise = null;
    });
  return inspirationalQuotePromise;
}

function getCurrentOrNextLesson(entries, now) {
  const weekdays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
  const todayName = now.format("dddd");
  if (!weekdays.includes(todayName)) {
    const nextWeekday = weekdays.find((day) => entries.some((entry) => entry.day === day));
    const next = nextWeekday && entries
      .filter((entry) => entry.day === nextWeekday)
      .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime))[0];
    return next ? { entry: next, timing: `${nextWeekday} · ${String(next.startTime).slice(0, 5)}` } : null;
  }

  const nowMinutes = now.hour() * 60 + now.minute();
  const todayEntries = entries
    .filter((entry) => entry.day === todayName)
    .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime));
  const current = todayEntries.find((entry) =>
    timeToMinutes(entry.startTime) <= nowMinutes &&
    timeToMinutes(entry.endTime) > nowMinutes
  );
  if (current) return { entry: current, timing: `Happening now · ${String(current.startTime).slice(0, 5)}–${String(current.endTime).slice(0, 5)}` };

  const laterToday = todayEntries.find((entry) => timeToMinutes(entry.startTime) > nowMinutes);
  if (laterToday) return { entry: laterToday, timing: `Next lesson today · ${String(laterToday.startTime).slice(0, 5)}` };

  for (let offset = 1; offset <= 7; offset++) {
    const day = now.clone().add(offset, "days").format("dddd");
    const next = entries
      .filter((entry) => entry.day === day)
      .sort((a, b) => timeToMinutes(a.startTime) - timeToMinutes(b.startTime))[0];
    if (next) {
      const label = offset === 1 ? "Tomorrow" : day;
      return { entry: next, timing: `Next lesson · ${label} at ${String(next.startTime).slice(0, 5)}` };
    }
  }
  return null;
}

// ── Helper: current year ───────────────────────────────────────────────────────
async function getCurrentYear() {
  return AcademicYear.findOne({
    where: {
      isCurrent: true
    },
    include: [{
      model: Term,
      as: 'terms'
    }]
  });
}

function activeStudentWhere(extra = {}) {
  return {
    isActive: true,
    status: "Active",
    ...extra,
  };
}

async function getTeacherAssignedStreamId(teacherId, classId) {
  if (!teacherId || !classId) return null;
  const rows = await TeacherClass.findAll({
    where: {
      teacherId,
      classId: parseInt(classId),
    },
  });
  const streamAssignment = rows.find((row) => row.streamId);
  return streamAssignment ? streamAssignment.streamId : null;
}

function buildTeacherStudentWhere(classId, streamId, extra = {}) {
  const where = activeStudentWhere({
    classId: parseInt(classId),
    ...extra,
  });
  if (streamId) where.streamId = streamId;
  return where;
}

async function getTeacherClassStreamMap(teacherId) {
  if (!teacherId) return {};
  const rows = await TeacherClass.findAll({
    where: {
      teacherId,
    },
    include: [{
        model: Class,
        as: "class",
      },
      {
        model: Stream,
        as: "stream",
      },
    ],
  });
  const classStreamMap = {};
  rows.forEach((row) => {
    if (!row.class) return;
    const cid = String(row.class.id);
    if (!classStreamMap[cid]) classStreamMap[cid] = [];
    if (row.stream) {
      const existing = classStreamMap[cid].find(
        (s) => String(s.id) === String(row.stream.id),
      );
      if (!existing)
        classStreamMap[cid].push({
          id: String(row.stream.id),
          name: row.stream.name,
        });
    }
  });
  return classStreamMap;
}

async function getTeacherClassStream(teacherId, classId, streamId) {
  if (!teacherId || !classId || !streamId) return null;
  const row = await TeacherClass.findOne({
    where: {
      teacherId,
      classId: parseInt(classId),
      streamId: parseInt(streamId),
    },
    include: [{
      model: Stream,
      as: "stream",
    }, ],
  });
  return row && row.stream ? row.stream.toJSON() : null;
}

// ── Helper: school day count between two dates ─────────────────────────────────
async function countSchoolDays(startDate, endDate) {
  const holidays = await require("../models").PublicHoliday.findAll();
  const holidayDates = new Set(holidays.map((h) => h.date));
  let count = 0;
  let d = moment(startDate);
  const end = moment(endDate);
  while (d.isSameOrBefore(end, "day")) {
    const dow = d.day();
    if (dow !== 0 && dow !== 6 && !holidayDates.has(d.format("YYYY-MM-DD")))
      count++;
    d.add(1, "day");
  }
  return count;
}

// ── Dashboard ──────────────────────────────────────────────────────────────────
router.get("/dashboard", async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = 10;

    const teacher = await Teacher.findById(req.session.teacher.id, {
      include: [{
        model: Department,
        as: "department",
      }, ],
    });
    let departmentClassCounts = null;
    if (["academician", "head_of_department"].includes(req.session.teacher.role) &&
        req.session.teacher.departmentId) {
      const departmentClasses = await Class.findAll({
        attributes: ["id", "name"],
        where: { departmentId: req.session.teacher.departmentId },
        order: [["name", "ASC"]],
      });
      const classIds = departmentClasses.map((cls) => cls.id);
      const counts = classIds.length ? await Student.count({
        attributes: ["classId"],
        where: activeStudentWhere({ classId: { $in: classIds } }),
        group: ["classId"],
      }) : [];
      const countsByClass = new Map(counts.map((row) => [String(row.classId), Number(row.count)]));
      departmentClassCounts = departmentClasses.map((cls) => ({
        id: cls.id,
        name: cls.name,
        studentCount: countsByClass.get(String(cls.id)) || 0,
      }));
    }
    const teacherClassRows = await TeacherClass.findAll({
      where: {
        teacherId: req.session.teacher.id,
      },
      include: [{
          model: Class,
          as: "class",
          include: [{
              model: Department,
              as: "department",
            },
            {
              model: Student,
              as: "students",
              where: activeStudentWhere(),
              required: false,
            },
          ],
        },
        {
          model: Stream,
          as: "stream",
        },
      ],
    });

    const assignedClasses = teacherClassRows
      .map((tc) => {
        const clsJson = tc.class.toJSON();

        // Filter students exactly to this stream if a stream is assigned (using string conversion for safety)
        if (tc.streamId && clsJson.students) {
          clsJson.students = clsJson.students.filter(
            (s) => String(s.streamId) === String(tc.streamId),
          );
        }

        return {
          ...clsJson,
          isClassTeacher: tc.isClassTeacher,
          assignmentId: tc.id,
          streamId: tc.streamId || null,
          stream: tc.stream ? tc.stream.toJSON() : null,
        };
      })
      .filter((c) => c.id);

    const classTeacherClasses = assignedClasses.filter((c) => c.isClassTeacher);
    const teacherSubjectRows = await TeacherSubject.findAll({
      where: {
        teacherId: req.session.teacher.id,
      },
      include: [{
          model: Subject,
          as: "subject",
        },
        {
          model: Class,
          as: "class",
        },
      ],
    });

    const today = moment().format("YYYY-MM-DD");
    const dayOfWeek = moment().day();
    const isWeekend = dayOfWeek === 0 || dayOfWeek === 6;
    const holiday = await PublicHoliday.findOne({
      where: {
        date: today,
      },
    });
    const canTakeAttendance = !isWeekend && !holiday;
    const currentYear = await getCurrentYear();
    const now = moment().utcOffset(180);
    const activeTerm = currentYear && currentYear.terms
      ? currentYear.terms.find((term) =>
        term.isOpen &&
        now.isSameOrAfter(term.startDate, "day") &&
        now.isSameOrBefore(term.endDate, "day")
      ) || currentYear.terms.find((term) => term.isOpen) || currentYear.terms[0]
      : null;
    const teacherTimetable = currentYear
      ? await Timetable.findAll({
        where: {
          teacherId: req.session.teacher.id,
          academicYear: currentYear.name,
          ...(activeTerm ? { term: activeTerm.name } : {})
        },
        include: [{
          model: Subject,
          as: "subject",
          include: [{ model: Class, as: "class" }]
        }]
      })
      : [];
    const teacherWelcome = {
      ...getTeacherGreeting(now.hour()),
      lesson: getCurrentOrNextLesson(teacherTimetable, now),
      message: await getInspirationalTeacherMessage()
    };

    const {
      count,
      rows: recentAttendance
    } = await Attendance.findAndCountAll({
      where: {
        takenBy: req.session.teacher.id,
      },
      limit: limit,
      offset: (page - 1) * limit,
      order: [
        ["date", "DESC"]
      ],
      include: [{
          model: Student,
          as: "student"
        },
        {
          model: Class,
          as: "class"
        },
      ],
    });

    res.render("teacher/dashboard", {
      title: "Teacher Dashboard",
      teacher: {
        ...teacher.toJSON(),
        classes: assignedClasses,
        teacherSubjects: teacherSubjectRows,
        classTeacherClasses,
      },
      teacherWelcome,
      departmentClassCounts,
      today,
      canTakeAttendance,
      isWeekend,
      holiday,
      recentAttendance,
      currentYear,
      pagination: {
        page,
        pages: Math.ceil(count / limit),
        total: count,
      },
      query: req.query,
      error: req.flash("error"),
      success: req.flash("success"),
    });
  } catch (err) {
    res.render("teacher/dashboard", {
      title: "Teacher Dashboard",
      teacher: null,
      teacherWelcome: {
        ...getTeacherGreeting(moment().utcOffset(180).hour()),
        lesson: null,
        message: getFallbackTeacherMessage()
      },
      today: "",
      canTakeAttendance: false,
      isWeekend: false,
      holiday: null,
      recentAttendance: [],
      currentYear: null,
      pagination: null,
      query: {},
      error: [err.message],
      success: [],
    });
  }
});

// ── Attendance ─────────────────────────────────────────────────────────────────
router.get("/attendance", async (req, res) => {
  const teacherClassRows = await TeacherClass.findAll({
    where: {
      teacherId: req.session.teacher.id,
    },
    include: [{
        model: Class,
        as: "class",
        include: [{
          model: Department,
          as: "department",
        }, ],
      },
      {
        model: Stream,
        as: "stream",
      },
    ],
  });
  const classes = teacherClassRows.map((tc) => tc.class).filter(Boolean);
  const classStreamMap = {};
  teacherClassRows.forEach((tc) => {
    if (!tc.class) return;
    const cid = String(tc.class.id);
    if (!classStreamMap[cid]) classStreamMap[cid] = [];
    if (tc.stream) {
      const existing = classStreamMap[cid].find(
        (s) => String(s.id) === String(tc.stream.id),
      );
      if (!existing)
        classStreamMap[cid].push({
          id: String(tc.stream.id),
          name: tc.stream.name,
        });
    }
  });

  let students = [],
    selectedClass = null,
    selectedStream = null;
  const today = moment().format("YYYY-MM-DD");
  let canTakeAttendance = true,
    blockReason = "";
  const dayOfWeek = moment().day();
  if (dayOfWeek === 0 || dayOfWeek === 6) {
    canTakeAttendance = false;
    blockReason = "Attendance is not taken on weekends";
  }
  const holiday = await PublicHoliday.findOne({
    where: {
      date: today,
    },
  });
  if (holiday) {
    canTakeAttendance = false;
    blockReason = `Today is a public holiday: ${holiday.name}`;
  }

  const selectedStreamId = req.query.streamId ?
    parseInt(req.query.streamId) :
    null;

  if (req.query.classId) {
    const resolvedStreamId =
      selectedStreamId ||
      (await getTeacherAssignedStreamId(
        req.session.teacher.id,
        req.query.classId,
      ));
    selectedClass = await Class.findById(req.query.classId);
    selectedStream = resolvedStreamId ?
      await getTeacherClassStream(
        req.session.teacher.id,
        req.query.classId,
        resolvedStreamId,
      ) :
      null;
    const rawStudents = await Student.findAll({
      where: buildTeacherStudentWhere(req.query.classId, resolvedStreamId),
      include: [{
        model: Stream,
        as: "stream",
      }, ],
      order: [
        ["fullName", "ASC"]
      ],
    });
    const existingAttendance = await Attendance.findAll({
      where: {
        classId: req.query.classId,
        date: today,
      },
    });
    students = rawStudents.map((s) => ({
      ...s.toJSON(),
      existingStatus: (existingAttendance.find((a) => a.studentId === s.id) || {}).status ||
        null,
    }));
  }

  res.render("teacher/attendance", {
    title: "Take Attendance",
    classes,
    students,
    selectedClass,
    selectedStream,
    today,
    canTakeAttendance,
    blockReason,
    classStreamMap,
    selectedStreamId,
    teacher: req.session.teacher,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/attendance/submit", async (req, res) => {
  try {
    const today = moment().format("YYYY-MM-DD");
    if ([0, 6].includes(moment().day()))
      throw new Error("Cannot take attendance on weekends");
    const holiday = await PublicHoliday.findOne({
      where: {
        date: today,
      },
    });
    if (holiday) throw new Error(`Cannot take attendance on ${holiday.name}`);
    const {
      classId,
      streamId
    } = req.body;
    const resolvedStreamId = streamId ?
      parseInt(streamId) :
      await getTeacherAssignedStreamId(req.session.teacher.id, classId);
    const students = await Student.findAll({
      where: buildTeacherStudentWhere(classId, resolvedStreamId),
    });
    for (const student of students) {
      const status = req.body[`status_${student.id}`];
      if (status) {
        await Attendance.upsert({
          studentId: student.id,
          classId,
          date: today,
          status,
          takenBy: req.session.teacher.id,
        });
      }
    }
    req.flash("success", "Attendance saved successfully");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect(
    `/teacher/attendance?classId=${req.body.classId}&streamId=${req.body.streamId || ""}`,
  );
});

// ── Print Attendance ───────────────────────────────────────────────────────────
router.get("/attendance/print", async (req, res) => {
  try {
    const {
      classId,
      date,
      streamId
    } = req.query;
    const resolvedStreamId = streamId ?
      parseInt(streamId) :
      await getTeacherAssignedStreamId(req.session.teacher.id, classId);
    const cls = await Class.findById(classId, {
      include: [{
        model: Department,
        as: "department",
      }, ],
    });
    const students = await Student.findAll({
      where: buildTeacherStudentWhere(classId, resolvedStreamId),
      order: [
        ["fullName", "ASC"]
      ],
    });
    let records = [];
    if (date) {
      records = await Attendance.findAll({
        where: {
          classId,
          date,
        },
        include: [{
          model: Student,
          as: "student",
        }, ],
      });
    }
    const summary = students.map((s) => {
      const rec = records.find((r) => r.studentId === s.id);
      return {
        student: s,
        status: rec ? rec.status : "not recorded",
      };
    });
    res.render("teacher/print-attendance", {
      title: "Print Attendance",
      cls,
      summary,
      date: date || moment().format("YYYY-MM-DD"),
      teacher: req.session.teacher,
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/teacher/attendance");
  }
});

// ── Attendance History ─────────────────────────────────────────────────────────
router.get("/attendance/history", async (req, res) => {
  const teacherClassRows = await TeacherClass.findAll({
    where: {
      teacherId: req.session.teacher.id,
    },
    include: [{
      model: Class,
      as: "class",
    }, ],
  });
  const classes = teacherClassRows.map((tc) => tc.class).filter(Boolean);
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  let records = [],
    total = 0;

  if (req.query.classId && req.query.date) {
    const streamId = await getTeacherAssignedStreamId(
      req.session.teacher.id,
      req.query.classId,
    );
    const studentRows = await Student.findAll({
      where: buildTeacherStudentWhere(req.query.classId, streamId),
      attributes: ["id"],
    });
    const studentIds = studentRows.map((row) => row.id);
    const {
      count,
      rows
    } = await Attendance.findAndCountAll({
      where: {
        classId: req.query.classId,
        date: req.query.date,
        studentId: studentIds,
      },
      include: [{
        model: Student,
        as: "student",
      }, ],
      order: [
        [{
            model: Student,
            as: "student",
          },
          "fullName",
          "ASC",
        ],
      ],
      limit,
      offset: (page - 1) * limit,
    });
    records = rows;
    total = count;
  }

  res.render("teacher/attendance-history", {
    title: "Attendance History",
    classes,
    records,
    teacher: req.session.teacher,
    query: req.query,
    pagination: {
      page,
      pages: Math.ceil(total / limit),
      total,
    },
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

// ── Marks ──────────────────────────────────────────────────────────────────────
router.get("/marks", async (req, res) => {
  const currentYear = await getCurrentYear();
  const teacherSubjectRows = await TeacherSubject.findAll({
    where: {
      teacherId: req.session.teacher.id,
    },
    include: [{
        model: Subject,
        as: "subject",
      },
      {
        model: Class,
        as: "class",
        include: [{
          model: Department,
          as: "department",
        }, ],
      },
    ],
  });
  const teacherClassRows = await TeacherClass.findAll({
    where: {
      teacherId: req.session.teacher.id,
    },
    include: [{
        model: Class,
        as: "class",
      },
      {
        model: Stream,
        as: "stream",
      },
    ],
  });
  const classStreamMap = {};
  teacherClassRows.forEach((tc) => {
    if (!tc.class) return;
    const cid = String(tc.class.id);
    if (!classStreamMap[cid]) classStreamMap[cid] = [];
    if (tc.stream) {
      const existing = classStreamMap[cid].find(
        (s) => String(s.id) === String(tc.stream.id),
      );
      if (!existing)
        classStreamMap[cid].push({
          id: String(tc.stream.id),
          name: tc.stream.name,
        });
    }
  });

  // ── Cascade: Dept → Class → Subject ─────────────────────────────────────────
  // deptMap: unique departments
  const deptMap = new Map();
  teacherSubjectRows.forEach((ts) => {
    if (ts.class && ts.class.department) {
      const dept = ts.class.department;
      if (!deptMap.has(dept.id))
        deptMap.set(dept.id, dept.toJSON ? dept.toJSON() : dept);
    }
  });
  const uniqueDepts = [...deptMap.values()];

  // cascadeMap[deptId][classId] = { class, subjects: [{id, name}] }
  const cascadeMap = {};
  teacherSubjectRows.forEach((ts) => {
    if (!ts.class || !ts.class.department || !ts.subject) return;
    const deptId = String(ts.class.department.id);
    const classId = String(ts.class.id);
    if (!cascadeMap[deptId]) cascadeMap[deptId] = {};
    if (!cascadeMap[deptId][classId]) {
      const cls = ts.class.toJSON ? ts.class.toJSON() : ts.class;
      cascadeMap[deptId][classId] = {
        cls,
        subjects: [],
      };
    }
    const subj = ts.subject.toJSON ? ts.subject.toJSON() : ts.subject;
    if (!cascadeMap[deptId][classId].subjects.find((s) => s.id === subj.id)) {
      cascadeMap[deptId][classId].subjects.push(subj);
    }
  });

  // Only show open terms for selection
  const openTerms =
    currentYear && currentYear.terms ?
    currentYear.terms.filter((t) => t.isOpen) :
    [];

  const term = req.query.term || (openTerms[0] ? openTerms[0].name : "Term 1");
  const year = req.query.year || (currentYear ? currentYear.name : "2024/2025");

  let students = [],
    selectedSubject = null,
    selectedClass = null,
    existingMarks = {};
  let selectedStream = null;
  let deptCode = "",
    isArtDesign = false;
  const selectedDeptId = req.query.deptId || "";
  const selectedClassId = req.query.classId || "";
  const selectedSubjectId = req.query.subjectId || "";
  const selectedStreamId = req.query.streamId ?
    parseInt(req.query.streamId) :
    null;

  if (selectedSubjectId && selectedClassId) {
    selectedSubject = await Subject.findById(selectedSubjectId);
    selectedClass = await Class.findById(selectedClassId, {
      include: [{
        model: Department,
        as: "department",
      }, ],
    });
    deptCode =
      selectedClass && selectedClass.department ?
      selectedClass.department.code :
      "";
    const className = selectedClass ? selectedClass.name : "";
    const subjectName = selectedSubject ? selectedSubject.name : "";
    isArtDesign = isArtDesignSenior(subjectName, className, deptCode);
    const isArtDesignJuniorMode = isArtDesignJunior(subjectName, className, deptCode);
    const isPrimary = isPrimaryClass(className, deptCode);

    // Marks entry always loads the whole class, regardless of stream or class-teacher assignment.
    const resolvedStreamId = null;
    selectedStream = null;
    students = await Student.findAll({
      where: buildTeacherStudentWhere(selectedClassId, null),
      include: [{
        model: Stream,
        as: "stream",
      }, ],
      order: [
        ["fullName", "ASC"]
      ],
    });
    students = await filterStudentsForSubject(students, selectedClass, selectedSubject);
    const marks = await Mark.findAll({
      where: {
        subjectId: selectedSubjectId,
        classId: selectedClassId,
        term,
        academicYear: year,
      },
    });
    const isArtPrimary = selectedSubject && selectedClass ? isArtDesignPrimary(selectedSubject.name, selectedClass.name, deptCode) : false;
    marks.forEach((m) => {
      const markObj = m.toJSON ? m.toJSON() : m;
      if (isArtDesign) {
        if (markObj.finalExam == null && markObj.totalScore != null) {
          markObj.finalExam = markObj.totalScore;
        }
        if (!markObj.finalExamMax) markObj.finalExamMax = 72;
      } else if (isArtPrimary) {
        if (markObj.finalExam == null && markObj.totalScore != null) {
          markObj.finalExam = Math.round((markObj.totalScore * 0.5) * 10) / 10;
        }
        if (!markObj.finalExamMax) markObj.finalExamMax = 50;
      }
      existingMarks[markObj.studentId] = markObj;
    });
  }

  res.render("teacher/marks", {
    title: "Enter Marks",
    teacherSubjectRows,
    uniqueDepts,
    cascadeMap,
    students,
    selectedSubject,
    selectedClass,
    existingMarks,
    deptCode,
    selectedDeptId,
    selectedClassId,
    selectedSubjectId,
    selectedStreamId,
    selectedStream,
    classStreamMap,
    isArtDesign,
    isArtDesignJunior: selectedSubject && selectedClass ? isArtDesignJunior(selectedSubject.name, selectedClass.name, deptCode) : false,
    isArtDesignPrimary: selectedSubject && selectedClass ? isArtDesignPrimary(selectedSubject.name, selectedClass.name, deptCode) : false,
    isPrimary: selectedClass ? isPrimaryClass(selectedClass.name, deptCode) : false,
    ART_MAX,
    term,
    year,
    currentYear,
    openTerms,
    teacher: req.session.teacher,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/marks/save", async (req, res) => {
  try {
    const {
      classId,
      subjectId,
      term,
      academicYear,
      section,
      isArtDesign: artFlag,
    } = req.body;

    const [selectedClass, selectedSubject] = await Promise.all([
      Class.findById(classId, { include: [{ model: Department, as: "department" }] }),
      Subject.findById(subjectId),
    ]);
    const deptCode = selectedClass && selectedClass.department ? selectedClass.department.code : "";
    const className = selectedClass ? selectedClass.name : "";
    const subjectName = selectedSubject ? selectedSubject.name : "";

    const isArtSenior = isArtDesignSenior(subjectName, className, deptCode);
    const isArtJunior = isArtDesignJunior(subjectName, className, deptCode);
    const isArtPrimary = isArtDesignPrimary(subjectName, className, deptCode);
    const isPrimary = isPrimaryClass(className, deptCode);

    if (section === "fe") {
      // ── Save Final Exam scores only ────────────────────────────────────────
      const feIds = Object.keys(req.body)
        .filter((k) => k.startsWith("fe_"))
        .map((k) => k.replace("fe_", ""));
      if (isArtSenior && feIds.some((studentId) => {
        const score = Number(req.body[`fe_${studentId}`]);
        return Number.isFinite(score) && score > 144;
      })) {
        req.flash("error", "Art & Design final exam marks cannot exceed 144. Please correct the score and try again.");
        return res.redirect(
          `/teacher/marks?subjectId=${subjectId}&classId=${classId}&streamId=${req.body.streamId || ""}&term=${term}&year=${academicYear}`,
        );
      }
      for (const studentId of feIds) {
        const finalExam = parseFloat(req.body[`fe_${studentId}`]);
        if (isNaN(finalExam)) continue;
        let finalExamMax = isArtSenior ? 144 : parseFloat(req.body[`femax_${studentId}`]);
        if (!isArtSenior && (isNaN(finalExamMax) || finalExamMax <= 0)) {
          finalExamMax = isPrimary ? 50 : isArtSenior ? 72 : null;
        }
        const [mark] = await Mark.findOrCreate({
          where: {
            studentId,
            subjectId,
            classId,
            term,
            academicYear,
          },
          defaults: {
            homework: 0,
            groupWork: 0,
            quiz: 0,
            classWork: 0,
            unitTest: 0,
            totalScore: 0,
            grade: "F",
            enteredBy: req.session.teacher.id,
          },
        });
        const updateData = {
          finalExam,
          enteredBy: req.session.teacher.id,
        };
        if (finalExamMax !== null) updateData.finalExamMax = finalExamMax;
        await mark.update(updateData);
      }
      req.flash("success", "Final Exam marks saved");
    } else if (isArtSenior) {
      // ── Art & Design (Year 10 & 11 Secondary): summation out of 72, cannot exceed 72 ──
      const studentIds = Object.keys(req.body)
        .filter((k) => k.startsWith("hw_"))
        .map((k) => k.replace("hw_", ""));

      // Validation pass: reject if sum > 72
      for (const studentId of studentIds) {
        const hw = parseScoreInput(req.body[`hw_${studentId}`]);
        const gw = parseScoreInput(req.body[`gw_${studentId}`]);
        const qz = parseScoreInput(req.body[`qz_${studentId}`]);
        const cw = parseScoreInput(req.body[`cw_${studentId}`]);
        const ut = parseScoreInput(req.body[`ut_${studentId}`]);
        const sum = Math.round((hw + gw + qz + cw + ut) * 10) / 10;
        if (sum > 72) {
          const st = await Student.findById(studentId);
          req.flash(
            "error",
            `Cannot save marks: The total marks for ${st ? st.fullName : "Student"} (${sum}) exceeds the maximum allowed score of 72 for Art & Design.`
          );
          return res.redirect(
            `/teacher/marks?subjectId=${subjectId}&classId=${classId}&streamId=${req.body.streamId || ""}&term=${term}&year=${academicYear}`
          );
        }
      }

      for (const studentId of studentIds) {
        const homework = parseScoreInput(req.body[`hw_${studentId}`]);
        const groupWork = parseScoreInput(req.body[`gw_${studentId}`]);
        const quiz = parseScoreInput(req.body[`qz_${studentId}`]);
        const classWork = parseScoreInput(req.body[`cw_${studentId}`]);
        const unitTest = parseScoreInput(req.body[`ut_${studentId}`]);
        const totalScore = Math.round((homework + groupWork + quiz + classWork + unitTest) * 10) / 10;
        const grade = artGrade(totalScore); // 'Pass' (>=29) or 'Fail'

        const existingMark = await Mark.findOne({
          where: { studentId, subjectId, classId, term, academicYear },
        });
        // Auto-fill final report mark to totalScore and max to 72
        const finalExam =
          existingMark && existingMark.finalExam != null && existingMark.finalExam !== existingMark.totalScore
            ? existingMark.finalExam
            : totalScore;
        const finalExamMax =
          existingMark && existingMark.finalExamMax ? existingMark.finalExamMax : 72;

        await Mark.upsert({
          studentId,
          subjectId,
          classId,
          term,
          academicYear,
          homework,
          groupWork,
          quiz,
          classWork,
          unitTest,
          gradingMethod: "summation",
          totalScore,
          grade,
          finalExam,
          finalExamMax,
          enteredBy: req.session.teacher.id,
        });
      }
      req.flash("success", "Art & Design marks saved (summation out of 72, final report score set to total)");
    } else if (isArtJunior) {
      // ── Art & Design (Year 7, 8, 9 Secondary): summation out of 100 ──
      const studentIds = Object.keys(req.body)
        .filter((k) => k.startsWith("hw_"))
        .map((k) => k.replace("hw_", ""));
      for (const studentId of studentIds) {
        const { sum } = calculateArtJuniorScore({
          homework: req.body[`hw_${studentId}`],
          groupWork: req.body[`gw_${studentId}`],
          quiz: req.body[`qz_${studentId}`],
          classWork: req.body[`cw_${studentId}`],
          unitTest: req.body[`ut_${studentId}`],
        });
        if (sum > 100) {
          const student = await Student.findById(studentId);
          req.flash(
            "error",
            `Cannot save marks: The total marks for ${student ? student.fullName : "Student"} (${sum}) exceeds the maximum allowed score of 100 for Year 7–9 Art & Design.`,
          );
          return res.redirect(
            `/teacher/marks?subjectId=${subjectId}&classId=${classId}&streamId=${req.body.streamId || ""}&term=${term}&year=${academicYear}`,
          );
        }
      }
      for (const studentId of studentIds) {
        const homework = parseScoreInput(req.body[`hw_${studentId}`]);
        const groupWork = parseScoreInput(req.body[`gw_${studentId}`]);
        const quiz = parseScoreInput(req.body[`qz_${studentId}`]);
        const classWork = parseScoreInput(req.body[`cw_${studentId}`]);
        const unitTest = parseScoreInput(req.body[`ut_${studentId}`]);
        const totalScore = calculateArtJuniorScore({
          homework,
          groupWork,
          quiz,
          classWork,
          unitTest,
        }).sum;
        const grade = getGrade(totalScore);
        await Mark.upsert({
          studentId,
          subjectId,
          classId,
          term,
          academicYear,
          homework,
          groupWork,
          quiz,
          classWork,
          unitTest,
          gradingMethod: "summation",
          totalScore,
          grade,
          enteredBy: req.session.teacher.id,
        });
      }
      req.flash("success", "Year 7–9 Art & Design marks saved (summation out of 100, dash counted as zero)");
    } else if (isArtPrimary) {
      // ── Primary department (Stage 1 to 6) Art & Design: summation to 100, pass mark 50, converted to 50% for FE ──
      const studentIds = Object.keys(req.body)
        .filter((k) => k.startsWith("hw_"))
        .map((k) => k.replace("hw_", ""));

      // Validation pass: reject if sum > 100
      for (const studentId of studentIds) {
        const hw = parseScoreInput(req.body[`hw_${studentId}`]);
        const gw = parseScoreInput(req.body[`gw_${studentId}`]);
        const qz = parseScoreInput(req.body[`qz_${studentId}`]);
        const cw = parseScoreInput(req.body[`cw_${studentId}`]);
        const ut = parseScoreInput(req.body[`ut_${studentId}`]);
        const sum = Math.round((hw + gw + qz + cw + ut) * 10) / 10;
        if (sum > 100) {
          const st = await Student.findById(studentId);
          req.flash(
            "error",
            `Cannot save marks: The total marks for ${st ? st.fullName : "Student"} (${sum}) exceeds the maximum allowed score of 100 for Art & Design.`
          );
          return res.redirect(
            `/teacher/marks?subjectId=${subjectId}&classId=${classId}&streamId=${req.body.streamId || ""}&term=${term}&year=${academicYear}`
          );
        }
      }

      for (const studentId of studentIds) {
        const homework = parseScoreInput(req.body[`hw_${studentId}`]);
        const groupWork = parseScoreInput(req.body[`gw_${studentId}`]);
        const quiz = parseScoreInput(req.body[`qz_${studentId}`]);
        const classWork = parseScoreInput(req.body[`cw_${studentId}`]);
        const unitTest = parseScoreInput(req.body[`ut_${studentId}`]);
        const totalScore = Math.round((homework + groupWork + quiz + classWork + unitTest) * 10) / 10;
        const grade = getPrimaryCAGrade(totalScore);
        const convertedFe = Math.round((totalScore * 0.5) * 10) / 10;

        const existingMark = await Mark.findOne({
          where: { studentId, subjectId, classId, term, academicYear },
        });
        const finalExam =
          existingMark && existingMark.finalExam != null && existingMark.finalExam !== Math.round(((existingMark.totalScore || 0) * 0.5) * 10) / 10
            ? existingMark.finalExam
            : convertedFe;
        const finalExamMax =
          existingMark && existingMark.finalExamMax ? existingMark.finalExamMax : 50;

        await Mark.upsert({
          studentId,
          subjectId,
          classId,
          term,
          academicYear,
          homework,
          groupWork,
          quiz,
          classWork,
          unitTest,
          gradingMethod: "summation",
          totalScore,
          grade,
          finalExam,
          finalExamMax,
          enteredBy: req.session.teacher.id,
        });
      }
      req.flash("success", "Primary Art & Design marks saved (summation to 100, converted to 50% for Final Exam)");
    } else {
      // ── Regular CA: weighted or unweighted (Primary other subjects + Secondary other subjects) ──
      const studentIds = Object.keys(req.body)
        .filter((k) => k.startsWith("hw_"))
        .map((k) => k.replace("hw_", ""));
      for (const studentId of studentIds) {
        const homework = parseScoreInput(req.body[`hw_${studentId}`]);
        const groupWork = parseScoreInput(req.body[`gw_${studentId}`]);
        const quiz = parseScoreInput(req.body[`qz_${studentId}`]);
        const classWork = parseScoreInput(req.body[`cw_${studentId}`]);
        const unitTest = parseScoreInput(req.body[`ut_${studentId}`]);
        const method = req.body[`method_${studentId}`] || "weighted";
        const totalScore = calculateScore(
          {
            homework,
            groupWork,
            quiz,
            classWork,
            unitTest,
          },
          method,
        );
        const grade = getGrade(totalScore);
        await Mark.upsert({
          studentId,
          subjectId,
          classId,
          term,
          academicYear,
          homework,
          groupWork,
          quiz,
          classWork,
          unitTest,
          gradingMethod: method,
          totalScore,
          grade,
          enteredBy: req.session.teacher.id,
        });
      }
      req.flash("success", "CA marks saved successfully");
    }
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect(
    `/teacher/marks?subjectId=${req.body.subjectId}&classId=${req.body.classId}&streamId=${req.body.streamId || ""}&term=${req.body.term}&year=${req.body.academicYear}`,
  );
});

// ── Helper: load student report data ─────────────────────────────────────────
async function loadStudentReportData(studentId, term, year, teacherId = null) {
  const student = await Student.findOne({
    where: {
      id: studentId,
      isActive: true,
      status: "Active",
    },
    include: [{
        model: Class,
        as: "class",
        include: [{
          model: Department,
          as: "department"
        }],
      },
      {
        model: Stream,
        as: "stream"
      },
    ],
  });
  if (!student)
    throw new Error("Student record not found or not available for reporting");
  if (teacherId && student.classId) {
    const assignments = await TeacherClass.findAll({
      where: { teacherId, classId: student.classId },
    });
    const hasUnrestrictedAssignment = assignments.some((row) => !row.streamId);
    const assignedStreams = assignments
      .filter((row) => row.streamId)
      .map((row) => String(row.streamId));
    if (!assignments.length ||
        (!hasUnrestrictedAssignment && !assignedStreams.includes(String(student.streamId)))) {
      throw new Error("You are not authorized to view this student");
    }
  }
  const allMarks = await Mark.findAll({
    where: {
      studentId,
      term,
      academicYear: year,
    },
    include: [{
      model: Subject,
      as: "subject"
    }],
  });
  const marks = await filterMarksForStudent(student, allMarks);
  const attendance = await Attendance.findAll({
    where: {
      studentId,
    },
  });
  const presentDays = attendance.filter((a) => a.status === "present").length;
  const totalDays = attendance.length;
  const reportComments = await ReportComment.findAll({
    where: {
      studentId,
      term,
      academicYear: year,
    },
  });
  const reportComment =
    reportComments.find((c) => c.classId === student.classId) ||
    reportComments.sort(
      (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
    )[0] ||
    null;
  const deptCode =
    student.class && student.class.department ?
    student.class.department.code :
    "";
  const isPrimary = isPrimaryClass(student.class ? student.class.name : "", deptCode);
  const formattedMarks = marks.map((m) => {
    const raw = m.toJSON ? m.toJSON() : m;
    const sName = raw.subject ? raw.subject.name : "";
    const cName = student.class ? student.class.name : "";
    if (isArtDesignSenior(sName, cName, deptCode)) {
      if ((raw.finalExam == null || raw.finalExam === 0) && raw.totalScore != null) {
        raw.finalExam = raw.totalScore;
      }
      if (!raw.finalExamMax) raw.finalExamMax = 72;
    } else if (isArtDesignPrimary(sName, cName, deptCode)) {
      if ((raw.finalExam == null || raw.finalExam === 0) && raw.totalScore != null) {
        raw.finalExam = Math.round((raw.totalScore * 0.5) * 10) / 10;
      }
      if (!raw.finalExamMax) raw.finalExamMax = 50;
    }
    return raw;
  });
  return {
    student: student.toJSON(),
    marks: formattedMarks,
    presentDays,
    totalDays,
    reportComment: reportComment ? reportComment.toJSON() : null,
    deptCode,
    isPrimary,
  };
}

function reportAccessKey(studentId, reportType, term, year) {
  return `${studentId}:${reportType}:${term}:${year}`;
}

async function renderReportAccessLock(req, res, reportType, studentId, term, year) {
  const existingRequest = await ReportAccessRequest.findOne({
    where: {
      teacherId: req.session.teacher.id,
      studentId,
      reportType,
      term,
      academicYear: year,
    },
  });
  const student = await Student.findOne({
    where: { id: studentId, isActive: true, status: "Active" },
    include: [{ model: Class, as: "class" }],
  });
  if (!student) throw new Error("Student record not found or not available for reporting");
  const assignments = await TeacherClass.findAll({
    where: { teacherId: req.session.teacher.id, classId: student.classId },
  });
  const hasUnrestrictedAssignment = assignments.some((row) => !row.streamId);
  const assignedStreams = assignments
    .filter((row) => row.streamId)
    .map((row) => String(row.streamId));
  if (!assignments.length ||
      (!hasUnrestrictedAssignment && !assignedStreams.includes(String(student.streamId)))) {
    throw new Error("You are not authorized to view this student");
  }
  const approvalIsActive = existingRequest &&
    existingRequest.status === "approved" &&
    existingRequest.expiresAt &&
    new Date(existingRequest.expiresAt).getTime() > Date.now();
  if (approvalIsActive) return true;
  res.status(403).render("teacher/report-access-locked", {
    title: "Report Access Approval",
    student: student.toJSON(),
    reportType,
    term,
    year,
    requestStatus: existingRequest && existingRequest.status === "approved" && !approvalIsActive ?
      null :
      (existingRequest ? existingRequest.status : null),
    teacher: req.session.teacher,
    error: req.flash("error"),
    success: req.flash("success"),
  });
  return false;
}

// ── Progressive Report Card (CA only) ────────────────────────────────────────
router.get("/progressive-report/:studentId", async (req, res) => {
  try {
    const currentYear = await getCurrentYear();
    const allTerms = currentYear && currentYear.terms ? currentYear.terms : [];
    const defaultTerm = allTerms[0] ? allTerms[0].name : "Term 1";
    const term = req.query.term || defaultTerm;
    const year =
      req.query.year || (currentYear ? currentYear.name : "2024/2025");
    const academicYears = await AcademicYear.findAll({
      include: [{
        model: Term,
        as: "terms"
      }],
      order: [
        ["startDate", "DESC"]
      ],
    });
    if (!(await renderReportAccessLock(
      req, res, "progressive", req.params.studentId, term, year,
    ))) return;
    const data = await loadStudentReportData(
      req.params.studentId,
      term,
      year,
      req.session.teacher.id,
    );
    if (isArtDesignJunior(
      "Art & Design",
      data.student.class ? data.student.class.name : "",
      data.deptCode,
    )) {
      data.marks.forEach((mark) => {
        mark.totalScore = calculateArtJuniorScore(mark).sum;
        mark.grade = getGrade(mark.totalScore);
      });
    }
    res.render("teacher/progressive-report", {
      title: "Progressive Report Card",
      ...data,
      term,
      year,
      getRemark,
      isArtDesignSubject,
      isArtDesignPrimary,
      isArtDesignJunior,
      ART_MAX,
      artGrade,
      currentYear,
      academicYears,
      allTerms,
      teacher: req.session.teacher,
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/teacher/report-cards");
  }
});

// ── Final Report Card (Final Exam only) ───────────────────────────────────────
router.get("/final-report/:studentId", async (req, res) => {
  try {
    const currentYear = await getCurrentYear();
    const allTerms = currentYear && currentYear.terms ? currentYear.terms : [];
    const defaultTerm = allTerms[0] ? allTerms[0].name : "Term 1";
    const term = req.query.term || defaultTerm;
    const year =
      req.query.year || (currentYear ? currentYear.name : "2024/2025");
    const academicYears = await AcademicYear.findAll({
      include: [{
        model: Term,
        as: "terms"
      }],
      order: [
        ["startDate", "DESC"]
      ],
    });
    if (!(await renderReportAccessLock(
      req, res, "final", req.params.studentId, term, year,
    ))) return;
    const data = await loadStudentReportData(
      req.params.studentId,
      term,
      year,
      req.session.teacher.id,
    );
    if (isStage12PrimaryFinalReportClass(
      data.student.class ? data.student.class.name : "",
      data.deptCode,
    )) {
      data.marks = data.marks.filter((mark) =>
        isStage12PrimaryFinalReportSubject(
          mark.subject ? mark.subject.name : "",
          data.student.class ? data.student.class.name : "",
          data.deptCode,
        ),
      );
    }
    res.render("teacher/final-report", {
      title: "Final Report Card",
      ...data,
      term,
      year,
      getRemark,
      getPrimaryExamGrade,
      primaryExamPassed,
      secondaryExamPassed,
      isArtDesignSubject,
      isArtDesignPrimary,
      getSecondaryJuniorRemark,
      getSecondarySeniorRemark,
      ART_MAX,
      artGrade,
      currentYear,
      academicYears,
      allTerms,
      teacher: req.session.teacher,
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/teacher/report-cards");
  }
});

// ── Keep old /report-card route as redirect to progressive ────────────────────
router.get("/report-card/:studentId", (req, res) => {
  res.redirect(
    `/teacher/progressive-report/${req.params.studentId}?${new URLSearchParams(req.query).toString()}`,
  );
});

router.post("/report-access/request", async (req, res) => {
  const { studentId, reportType, term, year } = req.body;
  try {
    if (!["progressive", "final"].includes(reportType) ||
        !/^\d+$/.test(String(studentId || "")) ||
        typeof term !== "string" || !term.trim() || term.length > 50 ||
        typeof year !== "string" || !year.trim() || year.length > 50) {
      throw new Error("Select a valid report, term, and academic year.");
    }

    const student = await Student.findOne({
      where: {
        id: Number(studentId),
        isActive: true,
        status: "Active",
      },
      include: [{ model: Class, as: "class" }],
    });
    if (!student || !student.classId || !student.class) {
      throw new Error("Student record not found or not available for reporting.");
    }
    const assignments = await TeacherClass.findAll({
      where: {
        teacherId: req.session.teacher.id,
        classId: student.classId,
      },
    });
    const hasUnrestrictedAssignment = assignments.some((row) => !row.streamId);
    const assignedStreams = assignments
      .filter((row) => row.streamId)
      .map((row) => String(row.streamId));
    if (!assignments.length ||
        (!hasUnrestrictedAssignment && !assignedStreams.includes(String(student.streamId)))) {
      throw new Error("You are not authorized to request access to this student's report.");
    }

    const academicYear = await AcademicYear.findOne({
      where: { name: year.trim() },
      include: [{
        model: Term,
        as: "terms",
        where: { name: term.trim() },
        required: true,
      }],
    });
    if (!academicYear) throw new Error("The selected term and academic year are not available.");

    const where = {
      teacherId: req.session.teacher.id,
      studentId: student.id,
      reportType,
      term: term.trim(),
      academicYear: year.trim(),
    };
    const existingRequest = await ReportAccessRequest.findOne({ where });
    if (existingRequest &&
        existingRequest.status === "approved" &&
        existingRequest.expiresAt &&
        new Date(existingRequest.expiresAt).getTime() > Date.now()) {
      return res.redirect(
        `/teacher/${reportType === "progressive" ? "progressive-report" : "final-report"}/${student.id}?term=${encodeURIComponent(term.trim())}&year=${encodeURIComponent(year.trim())}`,
      );
    }
    if (existingRequest && existingRequest.status === "pending") {
      req.flash("success", "Your request is already awaiting review.");
    } else if (existingRequest) {
      await existingRequest.update({
        status: "pending",
        reviewedByType: null,
        reviewedById: null,
        reviewerName: null,
        reviewNote: null,
        expiresAt: null,
      });
      req.flash("success", "Your new report access request was sent for review.");
    } else {
      await ReportAccessRequest.create({
        ...where,
        departmentId: student.class.departmentId,
        status: "pending",
      });
      req.flash("success", "Your report access request was sent for review.");
    }
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect("/teacher/report-cards");
});

// ── Report Cards List ──────────────────────────────────────────────────────────
router.get("/report-cards", async (req, res) => {
  const currentYear = await getCurrentYear();
  const teacherClassRows = await TeacherClass.findAll({
    where: {
      teacherId: req.session.teacher.id,
    },
    include: [{
        model: Class,
        as: "class",
        include: [{
          model: Student,
          as: "students"
        }],
      },
      {
        model: Stream,
        as: "stream",
      },
    ],
  });
  const classesById = {};
  teacherClassRows.forEach((tc) => {
    if (!tc.class) return;
    const classData = tc.class.toJSON();
    const classId = String(classData.id);
    if (!classesById[classId]) {
      classesById[classId] = {
        ...classData,
        students: [],
        isClassTeacher: false,
      };
    }
    classesById[classId].isClassTeacher =
      classesById[classId].isClassTeacher || Boolean(tc.isClassTeacher);
    const assignedStudents = (classData.students || []).filter((student) =>
      student.isActive &&
      student.status === "Active" &&
      (!tc.streamId || String(student.streamId) === String(tc.streamId)),
    );
    assignedStudents.forEach((student) => {
      if (!classesById[classId].students.some((existing) => String(existing.id) === String(student.id))) {
        classesById[classId].students.push(student);
      }
    });
  });
  const classes = Object.values(classesById);
  const classStreamMap = {};
  teacherClassRows.forEach((tc) => {
    if (!tc.class) return;
    const cid = String(tc.class.id);
    if (!classStreamMap[cid]) classStreamMap[cid] = [];
    if (tc.stream) {
      const existing = classStreamMap[cid].find(
        (s) => String(s.id) === String(tc.stream.id),
      );
      if (!existing)
        classStreamMap[cid].push({
          id: String(tc.stream.id),
          name: tc.stream.name,
        });
    }
  });
  const academicYears = await AcademicYear.findAll({
    include: [{
      model: Term,
      as: "terms"
    }],
    order: [
      ["startDate", "DESC"]
    ],
  });
  const reportRequests = await ReportAccessRequest.findAll({
    where: { teacherId: req.session.teacher.id },
  });
  const reportAccessByKey = {};
  reportRequests.forEach((request) => {
  const approvalIsActive = request.status === "approved" &&
    request.expiresAt &&
    new Date(request.expiresAt).getTime() > Date.now();
  reportAccessByKey[reportAccessKey(
    request.studentId,
    request.reportType,
    request.term,
    request.academicYear,
  )] = approvalIsActive ? "approved" : request.status === "approved" ? null : request.status;
  });
  res.render("teacher/report-cards", {
    title: "Report Cards",
    classes,
    classStreamMap,
    currentYear,
    academicYears,
    reportAccessByKey,
    teacher: req.session.teacher,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

// ── Exam Analysis Dashboard ───────────────────────────────────────────────────
router.get("/exam-analysis", async (req, res) => {
  const isAcademician = req.session.teacher.role === "academician";
  if (isAcademician && !req.session.teacher.departmentId) {
    return res.status(403).render("permission-denied", {
      title: "Access Restricted",
      message: "Your account must be assigned to a department to view exam analysis.",
      returnUrl: "/teacher/dashboard",
      user: req.session.teacher,
    });
  }
  const currentYear = await getCurrentYear();
  let classes;
  const classStreamMap = {};
  if (isAcademician) {
    const departmentClasses = await Class.findAll({
      where: { departmentId: req.session.teacher.departmentId },
      include: [
        { model: Department, as: "department" },
        { model: Stream, as: "streams" },
      ],
      order: [["name", "ASC"]],
    });
    classes = departmentClasses.map((cls) => cls.toJSON());
    classes.forEach((cls) => {
      classStreamMap[String(cls.id)] = (cls.streams || []).map((stream) => ({
        id: String(stream.id),
        name: stream.name,
      }));
    });
  } else {
    const teacherClassRows = await TeacherClass.findAll({
      where: {
        teacherId: req.session.teacher.id,
      },
      include: [{
        model: Class,
        as: "class",
        include: [{
          model: Department,
          as: "department"
        }],
      }, {
        model: Stream,
        as: "stream",
      }],
    });
    classes = teacherClassRows
      .filter((tc) => tc.class)
      .map((tc) => ({
        ...tc.class.toJSON(),
        isClassTeacher: tc.isClassTeacher,
      }))
      .filter((c) => c.id);
    teacherClassRows.forEach((tc) => {
      if (!tc.class) return;
      const cid = String(tc.class.id);
      if (!classStreamMap[cid]) classStreamMap[cid] = [];
      if (tc.stream) {
        const existing = classStreamMap[cid].find(
          (s) => String(s.id) === String(tc.stream.id),
        );
        if (!existing)
          classStreamMap[cid].push({
            id: String(tc.stream.id),
            name: tc.stream.name,
          });
      }
    });
  }
  const selectedClassId = req.query.classId || "";
  if (isAcademician && selectedClassId &&
      !classes.some((cls) => String(cls.id) === String(selectedClassId))) {
    return res.status(403).render("permission-denied", {
      title: "Access Restricted",
      message: "You may only view exam analysis for classes in your department.",
      returnUrl: "/teacher/exam-analysis",
      user: req.session.teacher,
    });
  }
  const selectedStreamId = req.query.streamId ?
    parseInt(req.query.streamId) :
    null;
  if (isAcademician && req.query.streamId &&
      (!selectedClassId || !selectedStreamId ||
       !(classStreamMap[String(selectedClassId)] || []).some(
         (stream) => String(stream.id) === String(req.query.streamId),
       ))) {
    return res.status(400).send("Select a valid stream for this class.");
  }
  const term =
    req.query.term ||
    (currentYear && currentYear.terms && currentYear.terms[0] ?
      currentYear.terms[0].name :
      "Term 1");
  const year = req.query.year || (currentYear ? currentYear.name : "2024/2025");
  const academicYears = await AcademicYear.findAll({
    include: [{
      model: Term,
      as: "terms"
    }],
    order: [
      ["startDate", "DESC"]
    ],
  });

  let analysisData = [];
  if (selectedClassId) {
    const resolvedStreamId = isAcademician ? selectedStreamId :
      (selectedStreamId ||
      (await getTeacherAssignedStreamId(
        req.session.teacher.id,
        selectedClassId,
      )));
    const cls =
      classes.find((c) => c.id == selectedClassId) ||
      (await Class.findById(selectedClassId, {
        include: [{
          model: Department,
          as: "department"
        }],
      }).then((c) => (c ? c.toJSON() : null)));
    const deptCode = cls && cls.department ? cls.department.code : "";
    const studentRows = await Student.findAll({
      where: buildTeacherStudentWhere(selectedClassId, resolvedStreamId),
      attributes: ["id"],
    });
    const studentIds = studentRows.map((r) => r.id);
    const marks = await Mark.findAll({
      where: {
        classId: selectedClassId,
        term,
        academicYear: year,
        studentId: studentIds,
      },
      include: [{
          model: Subject,
          as: "subject"
        },
        {
          model: Student,
          as: "student"
        },
      ],
    });
    const totalStudents = studentIds.length;
    analysisData = {
      cls,
      deptCode,
      totalStudents,
      subjects: buildExamAnalysis(
        marks.map((m) => m.toJSON()),
        deptCode,
      ),
    };
  }

  res.render("teacher/exam-analysis", {
    title: "Exam Analysis",
    classes,
    classStreamMap,
    analysisData,
    selectedClassId,
    selectedStreamId,
    term,
    year,
    currentYear,
    academicYears,
    teacher: req.session.teacher,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

// ── Academic Report (Final Exam only — printable) ─────────────────────────────
router.get("/academic-report/:classId", async (req, res) => {
  try {
    const currentYear = await getCurrentYear();
    const term =
      req.query.term ||
      (currentYear && currentYear.terms && currentYear.terms[0] ?
        currentYear.terms[0].name :
        "Term 1");
    const year =
      req.query.year || (currentYear ? currentYear.name : "2024/2025");
    const cls = await Class.findById(req.params.classId, {
      include: [{
        model: Department,
        as: "department"
      }],
    });
    if (!cls) throw new Error("Class record not found.");
    const deptCode = cls && cls.department ? cls.department.code : "";
    const isPrimary = deptCode === "Primary" || deptCode === "EYC";
    const classAssignments = await TeacherClass.findAll({
      where: {
        teacherId: req.session.teacher.id,
        classId: req.params.classId,
      },
    });
    if (!classAssignments.length) throw new Error("You are not authorized to view this class.");
    const hasUnrestrictedAssignment = classAssignments.some((row) => !row.streamId);
    const assignedStreams = classAssignments
      .filter((row) => row.streamId)
      .map((row) => String(row.streamId));
    const studentWhere = buildTeacherStudentWhere(req.params.classId, null);
    if (!hasUnrestrictedAssignment) studentWhere.streamId = { $in: assignedStreams };
    const students = await Student.findAll({
      where: studentWhere,
      include: [{
        model: Stream,
        as: "stream"
      }],
      order: [
        ["fullName", "ASC"]
      ],
    });
    const approvedStudentIds = await ReportAccessRequest.findAll({
      where: {
        teacherId: req.session.teacher.id,
        studentId: { $in: students.map((student) => student.id) },
        reportType: "final",
        term,
        academicYear: year,
        status: "approved",
        expiresAt: { $gt: new Date() },
      },
    });
    if (approvedStudentIds.length !== students.length) {
      return res.status(403).render("teacher/class-report-access-locked", {
        title: "Report Access Approval",
        cls,
        term,
        year,
        teacher: req.session.teacher,
        error: req.flash("error"),
        success: req.flash("success"),
      });
    }
    const marks = await Mark.findAll({
      where: {
        classId: req.params.classId,
        term,
        academicYear: year,
      },
      include: [{
        model: Subject,
        as: "subject"
      }],
    });
    // Group marks by student
    const marksByStudent = {};
    marks.forEach((m) => {
      if (!marksByStudent[m.studentId]) marksByStudent[m.studentId] = [];
      marksByStudent[m.studentId].push(m.toJSON());
    });
    const studentReports = students.map((s) => ({
      student: s.toJSON(),
      marks: marksByStudent[s.id] || [],
    }));
    // Get unique subjects
    const subjectMap = {};
    marks.forEach((m) => {
      if (m.subject && !subjectMap[m.subjectId])
        subjectMap[m.subjectId] = m.subject.toJSON();
    });
    const subjects = Object.values(subjectMap);

    res.render("teacher/academic-report", {
      title: "Academic Report",
      cls,
      deptCode,
      isPrimary,
      subjects,
      studentReports,
      term,
      year,
      getPrimaryExamGrade,
      primaryExamPassed,
      secondaryExamPassed,
      teacher: req.session.teacher,
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/teacher/exam-analysis");
  }
});

// ── Report Comments (Class Teacher only) ──────────────────────────────────────
router.get("/comments", async (req, res) => {
  const currentYear = await getCurrentYear();

  // Find classes where this teacher is class teacher
  const ctRows = await TeacherClass.findAll({
    where: {
      teacherId: req.session.teacher.id,
      isClassTeacher: true,
    },
    include: [{
        model: Class,
        as: "class",
        include: [{
          model: Department,
          as: "department"
        }],
      },
      {
        model: Stream,
        as: "stream",
      },
    ],
  });
  const ctClasses = ctRows.map((r) => ({
    ...r.class.toJSON(),
    isClassTeacher: true,
    streamId: r.streamId || null,
    stream: r.stream ? r.stream.toJSON() : null,
  }));

  const classStreamMap = {};
  ctClasses.forEach((cls) => {
    const cid = String(cls.id);
    if (!classStreamMap[cid]) classStreamMap[cid] = [];
    classStreamMap[cid].push({
      id: cls.streamId ? String(cls.streamId) : "",
      name: cls.stream ? cls.stream.name : "All streams",
    });
  });

  const term =
    req.query.term ||
    (currentYear && currentYear.terms && currentYear.terms[0] ?
      currentYear.terms[0].name :
      "Term 1");
  const year = req.query.year || (currentYear ? currentYear.name : "2024/2025");
  const academicYears = await AcademicYear.findAll({
    include: [{
      model: Term,
      as: "terms"
    }],
    order: [
      ["startDate", "DESC"]
    ],
  });

  let students = [],
    selectedClass = null,
    existingComments = {},
    classMarks = {};
  const selectedStreamId = req.query.streamId ?
    parseInt(req.query.streamId) :
    null;

  if (req.query.classId) {
    selectedClass = ctClasses.find(
      (c) =>
      c.id == req.query.classId &&
      (!selectedStreamId || c.streamId === selectedStreamId),
    );
    if (!selectedClass) {
      const fallback = ctClasses.find((c) => c.id == req.query.classId);
      if (fallback) selectedClass = fallback;
      else {
        req.flash("error", "You are not the class teacher for this class");
        return res.redirect("/teacher/comments");
      }
    }

    const teacherStreamId = await getTeacherAssignedStreamId(
      req.session.teacher.id,
      req.query.classId,
    );
    const resolvedStreamId = selectedStreamId || teacherStreamId;
    const studentWhere = activeStudentWhere({
      classId: req.query.classId,
    });
    if (resolvedStreamId) studentWhere.streamId = resolvedStreamId;

    students = await Student.findAll({
      where: studentWhere,
      include: [{
        model: Stream,
        as: "stream"
      }],
      order: [
        ["fullName", "ASC"]
      ],
    });

    // Load existing comments
    const comments = await ReportComment.findAll({
      where: {
        classId: req.query.classId,
        term,
        academicYear: year,
      },
    });
    comments.forEach((c) => {
      existingComments[c.studentId] = c;
    });

    // Load marks summary per student for AI context
    const marks = await Mark.findAll({
      where: {
        classId: req.query.classId,
        term,
        academicYear: year,
      },
      include: [{
        model: Subject,
        as: "subject"
      }],
    });
    marks.forEach((m) => {
      if (!classMarks[m.studentId]) classMarks[m.studentId] = [];
      classMarks[m.studentId].push(m.toJSON());
    });

    // Load attendance per student
    const attendance = await Attendance.findAll({
      where: {
        classId: req.query.classId,
      },
    });
    const attMap = {};
    students.forEach((s) => {
      const recs = attendance.filter((a) => a.studentId === s.id);
      attMap[s.id] = {
        present: recs.filter((r) => r.status === "present").length,
        absent: recs.filter((r) => r.status === "absent").length,
        sick: recs.filter((r) => r.status === "sick").length,
        total: recs.length,
      };
    });

    students = students.map((s) => ({
      ...s.toJSON(),
      attendance: attMap[s.id] || {
        present: 0,
        absent: 0,
        sick: 0,
        total: 0,
      },
      marks: classMarks[s.id] || [],
    }));
  }

  res.render("teacher/comments", {
    title: "Report Comments",
    ctClasses,
    selectedClass,
    students,
    existingComments,
    classStreamMap,
    selectedStreamId,
    term,
    year,
    currentYear,
    academicYears,
    teacher: req.session.teacher,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/comments/save", async (req, res) => {
  try {
    const {
      classId,
      streamId,
      term,
      academicYear
    } = req.body;
    const parsedStreamId = streamId ? parseInt(streamId) : null;

    // Verify this teacher is class teacher for this class/stream
    const ctRow = await TeacherClass.findOne({
      where: {
        teacherId: req.session.teacher.id,
        classId: parseInt(classId),
        streamId: parsedStreamId || null,
        isClassTeacher: true,
      },
    });
    if (!ctRow) throw new Error("You are not the class teacher for this class");

    const studentWhere = activeStudentWhere({
      classId: parseInt(classId),
    });
    if (parsedStreamId) studentWhere.streamId = parsedStreamId;
    const students = await Student.findAll({
      where: studentWhere,
    });
    for (const student of students) {
      const comment = req.body[`comment_${student.id}`];
      if (comment && comment.trim()) {
        await ReportComment.upsert({
          studentId: student.id,
          classId,
          teacherId: req.session.teacher.id,
          term,
          academicYear,
          comment: comment.trim(),
        });
      }
    }
    req.flash("success", "Comments saved successfully");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect(
    `/teacher/comments?classId=${req.body.classId}&streamId=${req.body.streamId || ""}&term=${req.body.term}&year=${req.body.academicYear}`,
  );
});

// ── AI Generate Comment for one student ───────────────────────────────────────
router.post("/comments/generate", async (req, res) => {
  try {
    const {
      studentId,
      classId,
      streamId,
      term,
      academicYear
    } = req.body;

    // Coerce to integers for reliable DB matching
    const studentIdInt = parseInt(studentId);
    const classIdInt = parseInt(classId);
    const streamIdInt = streamId ? parseInt(streamId) : null;

    if (!studentIdInt || !classIdInt || !term || !academicYear) {
      return res.status(400).json({
        error: "Missing required fields: studentId, classId, term, academicYear",
      });
    }

    // Verify class teacher — use parseInt to avoid string/int mismatch
    const ctRow = await TeacherClass.findOne({
      where: {
        teacherId: parseInt(req.session.teacher.id),
        classId: classIdInt,
        streamId: streamIdInt || null,
        isClassTeacher: true,
      },
    });
    if (!ctRow) {
      return res.status(403).json({
        error: "You are not the class teacher for this class",
      });
    }

    const student = await Student.findOne({
      where: {
        id: studentIdInt,
        ...(streamIdInt ?
          {
            streamId: streamIdInt,
          } :
          {}),
      },
    });
    if (!student) {
      return res.status(404).json({
        error: "Student not found",
      });
    }

    const marks = await Mark.findAll({
      where: {
        studentId: studentIdInt,
        classId: classIdInt,
        term,
        academicYear,
      },
      include: [{
        model: Subject,
        as: "subject"
      }],
    });
    const attendance = await Attendance.findAll({
      where: {
        studentId: studentIdInt,
        classId: classIdInt,
      },
    });
    const present = attendance.filter((a) => a.status === "present").length;
    const absent = attendance.filter((a) => a.status === "absent").length;
    const sick = attendance.filter((a) => a.status === "sick").length;
    const total = attendance.length;
    const attPct = total > 0 ? Math.round((present / total) * 100) : 0;

    const marksInfo =
      marks.length > 0 ?
      marks
      .map((m) => {
        const subj = m.subject ? m.subject.name : "Unknown";
        return `${subj}: ${m.totalScore ? m.totalScore.toFixed(1) : "N/A"} (${m.grade || "N/A"})`;
      })
      .join(", ") :
      "No marks recorded yet";

    const avgScore =
      marks.length > 0 ?
      marks.reduce((s, m) => s + (m.totalScore || 0), 0) / marks.length :
      null;

    // Build first name from full name
    const firstName = student.fullName.split(" ")[0];

    const prompt = `You are a class teacher writing a brief end-of-term report card comment for a student. Be encouraging, honest, and professional. Keep it to 2-3 sentences maximum. Do not use bullet points or headers.

Student name: ${student.fullName} (use first name "${firstName}" in the comment)
Term: ${term}, Academic Year: ${academicYear}
Attendance: ${present} present, ${absent} absent, ${sick} sick out of ${total} recorded days (${attPct}% attendance rate)
Subject results: ${marksInfo}
${avgScore !== null ? `Overall average score: ${avgScore.toFixed(1)}%` : ""}

Write only the report card comment text, nothing else.`;

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey || apiKey === "your_anthropic_api_key_here") {
      return res.status(500).json({
        error: "ANTHROPIC_API_KEY is not configured in your .env file",
      });
    }

    const response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-4-6",
        max_tokens: 250,
        messages: [{
          role: "user",
          content: prompt,
        }, ],
      }),
    });

    if (!response.ok) {
      const errBody = await response.text();
      console.error("Anthropic API error:", response.status, errBody);
      let friendlyError = `API error (${response.status})`;
      try {
        const parsed = JSON.parse(errBody);
        if (parsed.error && parsed.error.message)
          friendlyError = parsed.error.message;
      } catch (e) {}
      return res.status(500).json({
        error: friendlyError,
      });
    }

    const data = await response.json();
    const comment =
      data.content && data.content[0] && data.content[0].text ?
      data.content[0].text.trim() :
      null;

    if (!comment) {
      console.error("Unexpected API response:", JSON.stringify(data));
      return res.status(500).json({
        error: "No comment returned by AI. Response: " + JSON.stringify(data),
      });
    }

    res.json({
      comment,
    });
  } catch (err) {
    console.error("Generate comment error:", err);
    res.status(500).json({
      error: err.message || "Server error",
    });
  }
});

// ── Timetable and substitute requests ─────────────────────────────────────────
const timetableDays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
const timetableSlots = [{
    label: "08:05 - 08:50",
    start: "08:05",
    end: "08:50"
  },
  {
    label: "08:55 - 09:40",
    start: "08:55",
    end: "09:40"
  },
  {
    label: "09:45 - 10:30",
    start: "09:45",
    end: "10:30"
  },
  {
    label: "BREAK",
    break: true,
    note: "10:30 - 11:00"
  },
  {
    label: "11:00 - 11:45",
    start: "11:00",
    end: "11:45"
  },
  {
    label: "11:45 - 12:30",
    start: "11:45",
    end: "12:30"
  },
  {
    label: "BREAK",
    break: true,
    note: "12:30 - 13:15"
  },
  {
    label: "13:15 - 14:00",
    start: "13:15",
    end: "14:00"
  },
  {
    label: "14:05 - 14:50",
    start: "14:05",
    end: "14:50"
  },
];

function timeToMinutes(value) {
  const parts = String(value || "00:00").split(":");
  return parseInt(parts[0], 10) * 60 + parseInt(parts[1], 10);
}

function overlaps(first, second) {
  return timeToMinutes(first.startTime) < timeToMinutes(second.endTime) &&
    timeToMinutes(first.endTime) > timeToMinutes(second.startTime);
}

async function getAvailableSubstituteTeachers(lesson, teacherId, departmentId, term, year) {
  const teachers = await Teacher.findAll({
    where: {
      departmentId,
      isActive: true,
      id: {
        $ne: teacherId
      }
    },
    order: [
      ["fullName", "ASC"]
    ],
  });
  const timetables = await Timetable.findAll({
    where: {
      term,
      academicYear: year,
      day: lesson.day
    },
  });
  return teachers.filter((candidate) =>
    !timetables.some((entry) =>
      String(entry.teacherId) === String(candidate.id) && overlaps(lesson, entry),
    ),
  );
}

router.get('/timetable', async (req, res) => {
  try {
    const currentYear = await getCurrentYear();
    const openTerms = currentYear && currentYear.terms ? currentYear.terms.filter(t => t.isOpen) : [];
    const term = req.query.term || (openTerms[0] ? openTerms[0].name : (currentYear && currentYear.terms && currentYear.terms[0] ? currentYear.terms[0].name : 'Term 1'));
    const year = req.query.year || (currentYear ? currentYear.name : '2026/2027');

    // load teacher's assigned subjects for select
    const teacherSubjectRows = await TeacherSubject.findAll({
      where: {
        teacherId: req.session.teacher.id
      },
      include: [{
        model: Subject,
        as: 'subject',
        include: [{
          model: Class,
          as: 'class'
        }]
      }]
    });

    const subjects = teacherSubjectRows.map(r => r.subject).filter(Boolean);

    const entries = await Timetable.findAll({
      where: {
        teacherId: req.session.teacher.id,
        term,
        academicYear: year
      },
      include: [{
        model: Subject,
        as: 'subject',
        include: [{
          model: Class,
          as: 'class'
        }]
      }],
      order: [
        ['day', 'ASC'],
        ['startTime', 'ASC']
      ]
    });
    const availableSubstitutes = {};
    for (const entry of entries) {
      availableSubstitutes[entry.id] = await getAvailableSubstituteTeachers(
        entry,
        req.session.teacher.id,
        req.session.teacher.departmentId,
        term,
        year,
      );
    }
    const substituteRequests = await SubstituteRequest.findAll({
      where: {
        substituteTeacherId: req.session.teacher.id,
        status: "pending"
      },
      include: [{
          model: Timetable,
          as: "timetable",
          include: [{
            model: Subject,
            as: "subject",
            include: [{
              model: Class,
              as: "class"
            }]
          }],
        },
        {
          model: Teacher,
          as: "requester"
        },
      ],
      order: [
        ["createdAt", "DESC"]
      ],
    });
    const acceptedSubstituteRequests = await SubstituteRequest.findAll({
      where: {
        status: "accepted",
        $or: [{
            requesterTeacherId: req.session.teacher.id
          },
          {
            substituteTeacherId: req.session.teacher.id
          },
        ],
      },
      include: [{
          model: Teacher,
          as: "requester"
        },
        {
          model: Teacher,
          as: "substitute"
        },
        {
          model: Timetable,
          as: "timetable",
          include: [{
            model: Subject,
            as: "subject",
            include: [{
              model: Class,
              as: "class"
            }]
          }],
        },
      ],
      order: [
        ["updatedAt", "DESC"]
      ],
    });

    res.render('teacher/timetable', {
      title: 'My Timetable',
      entries,
      term,
      year,
      openTerms,
      subjects,
      timetableDays,
      timetableSlots,
      availableSubstitutes,
      substituteRequests,
      acceptedSubstituteRequests,
      teacher: req.session.teacher,
      error: req.flash('error'),
      success: req.flash('success')
    });

  } catch (err) {
    req.flash('error', err.message);
    res.redirect('/teacher/dashboard');
  }
});

router.post('/timetable/substitute-requests/:id/respond', async (req, res) => {
  try {
    const request = await SubstituteRequest.findById(req.params.id);
    if (!request || String(request.substituteTeacherId) !== String(req.session.teacher.id)) {
      throw new Error("Substitute request not found.");
    }
    if (!["accepted", "declined"].includes(req.body.status)) {
      throw new Error("Invalid substitute response.");
    }
    if (req.body.status === "accepted") {
      const lesson = await Timetable.findById(request.timetableId);
      const conflicts = await Timetable.findAll({
        where: {
          teacherId: req.session.teacher.id,
          day: lesson.day,
          term: lesson.term,
          academicYear: lesson.academicYear,
        },
      });
      if (conflicts.some((conflict) => overlaps(lesson, conflict))) {
        throw new Error("You are no longer free during this lesson.");
      }
    }
    await request.update({
      status: req.body.status
    });
    req.flash("success", req.body.status === "accepted" ? "Substitute request accepted." : "Substitute request declined.");
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect("/teacher/timetable");
});

router.post('/timetable/:id/substitute', async (req, res) => {
  const redirectUrl = `/teacher/timetable?term=${encodeURIComponent(req.body.term || '')}&year=${encodeURIComponent(req.body.academicYear || '')}`;
  try {
    const lesson = await Timetable.findById(req.params.id);
    if (!lesson || String(lesson.teacherId) !== String(req.session.teacher.id)) {
      throw new Error("Lesson not found or not owned by you.");
    }
    const substituteTeacherId = parseInt(req.body.substituteTeacherId, 10);
    const candidates = await getAvailableSubstituteTeachers(
      lesson,
      req.session.teacher.id,
      req.session.teacher.departmentId,
      lesson.term,
      lesson.academicYear,
    );
    if (!candidates.some((candidate) => String(candidate.id) === String(substituteTeacherId))) {
      throw new Error("That teacher is not free during this lesson.");
    }
    const existing = await SubstituteRequest.findOne({
      where: {
        timetableId: lesson.id,
        substituteTeacherId,
        status: "pending"
      },
    });
    if (existing) throw new Error("A substitute request is already pending for this teacher.");
    await SubstituteRequest.create({
      timetableId: lesson.id,
      requesterTeacherId: req.session.teacher.id,
      substituteTeacherId,
      note: String(req.body.note || "").trim() || null,
    });
    req.flash("success", "Substitute request sent to the selected teacher.");
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect(redirectUrl);
});

router.post('/timetable/save', async (req, res) => {
  try {
    const {
      subjectId,
      day,
      startTime,
      endTime,
      location,
      color,
      term,
      academicYear
    } = req.body;
    if (!subjectId || !day || !startTime || !endTime) throw new Error('Subject, day, start time and end time are required');
    const slot = timetableSlots.find((item) =>
      !item.break && item.start === String(startTime).slice(0, 5) &&
      item.end === String(endTime).slice(0, 5)
    );
    if (!timetableDays.includes(String(day)) || !slot) {
      throw new Error('Select a valid lesson slot from the timetable.');
    }
    const lessonColor = /^#[0-9a-fA-F]{6}$/.test(String(color || "")) ?
      String(color) :
      "#dbeafe";

    // verify teacher teaches this subject
    const ts = await TeacherSubject.findOne({
      where: {
        teacherId: req.session.teacher.id,
        subjectId
      }
    });
    if (!ts) throw new Error('You are not assigned to this subject');
    const existingEntries = await Timetable.findAll({
      where: {
        teacherId: req.session.teacher.id,
        day: String(day),
        term: term || '',
        academicYear: academicYear || '',
      },
    });
    if (existingEntries.some((entry) => overlaps({
          startTime: String(startTime),
          endTime: String(endTime)
        },
        entry,
      ))) {
      throw new Error('You already have a lesson in that timetable slot.');
    }

    await Timetable.create({
      teacherId: req.session.teacher.id,
      subjectId: parseInt(subjectId),
      day: String(day),
      startTime: String(startTime),
      endTime: String(endTime),
      location: location ? String(location).trim() : null,
      color: lessonColor,
      term: term || '',
      academicYear: academicYear || ''
    });

    req.flash('success', 'Timetable entry saved');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect(`/teacher/timetable?term=${encodeURIComponent(req.body.term || '')}&year=${encodeURIComponent(req.body.academicYear || '')}`);
});

router.post('/timetable/:id/delete', async (req, res) => {
  try {
    // FIXED: Changed findByPk to findById
    const row = await Timetable.findById(req.params.id);
    if (!row) throw new Error('Timetable entry not found');
    if (String(row.teacherId) !== String(req.session.teacher.id)) throw new Error('Not allowed');

    await row.destroy();
    req.flash('success', 'Timetable entry removed');
  } catch (err) {
    req.flash('error', err.message);
  }
  res.redirect(`/teacher/timetable?term=${encodeURIComponent(req.body.term || '')}&year=${encodeURIComponent(req.body.academicYear || '')}`);
});

module.exports = router;
