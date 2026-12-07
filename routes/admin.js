const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const moment = require("moment");
const {
  requireAdminArea
} = require("../middleware/auth");
const {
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
  parseScoreInput,
  calculateArtJuniorScore,
  calculatePrimaryScore,
  getPrimaryCAGrade,
  ART_MAX,
  artGrade,
  calculateScore,
  calculateArtScore,
  getSecondaryJuniorRemark,
  getSecondarySeniorRemark,
} = require("../utils/grading");
const {
  filterMarksForStudent,
  filterStudentsForSubject
} = require("../utils/electives");
const {
  sendPasswordResetEmail
} = require("../utils/mailer");
const crypto = require("crypto");
const multer = require("multer");
const {
  runBackup,
  pruneOldBackups
} = require("../utils/backup");
const {
  importStudentsFromCSV
} = require("../utils/csvImport");
const fs = require("fs");
const path = require("path");

// Multer config — store uploaded CSVs in /uploads
const upload = multer({
  dest: path.join(__dirname, "../uploads/"),
  limits: {
    fileSize: 5 * 1024 * 1024
  }, // 5 MB max
  fileFilter: (req, file, cb) => {
    if (
      file.mimetype === "text/csv" ||
      file.originalname.toLowerCase().endsWith(".csv")
    ) {
      cb(null, true);
    } else {
      cb(new Error("Only CSV files are allowed"));
    }
  },
});
const {
  sequelize,
  AcademicYear,
  Term,
  Department,
  Teacher,
  Class,
  Stream,
  Subject,
  Student,
  DeletedStudent,
  TeacherClass,
  TeacherSubject,
  ClassSubject,
  Attendance,
  Mark,
  PublicHoliday,
  ReportComment,
  Timetable,
  SubstituteRequest,
  ReportAccessRequest,
  ActivityLog,
} = require("../models");

router.use(requireAdminArea);

// ── Safe flash helper ─────────────────────────────────────────────────────────
function flash(req, type) {
  try {
    return req.flash(type) || [];
  } catch (e) {
    return [];
  }
}

// ── Helper: get current academic year ─────────────────────────────────────────
async function getCurrentYear() {
  return AcademicYear.findOne({
    where: {
      isCurrent: true
    },
    include: [{
      model: Term,
      as: "terms"
    }],
  });
}

async function getOpenTermDateRange(fromDate, toDate) {
  const currentYear = await getCurrentYear();
  const today = moment().format("YYYY-MM-DD");
  const openTerms = currentYear && currentYear.terms ?
    currentYear.terms.filter((term) => term.isOpen) : [];
  const activeTerm =
    openTerms.find(
      (term) =>
      moment(today).isSameOrAfter(term.startDate, "day") &&
      moment(today).isSameOrBefore(term.endDate, "day"),
    ) || openTerms[0];

  if (!activeTerm) return null;

  const start = fromDate && moment(fromDate).isAfter(activeTerm.startDate, "day") ?
    fromDate :
    activeTerm.startDate;
  const end = toDate && moment(toDate).isBefore(activeTerm.endDate, "day") ?
    toDate :
    activeTerm.endDate;

  return {
    startDate: start,
    endDate: end,
    term: activeTerm,
    valid: !moment(start).isAfter(end, "day"),
  };
}

async function countSchoolDays(startDate, endDate) {
  if (!startDate || !endDate || moment(startDate).isAfter(endDate, "day")) return 0;
  const holidays = await PublicHoliday.findAll({
    where: {
      date: {
        $between: [startDate, endDate]
      }
    },
  });
  const holidayDates = new Set(holidays.map((holiday) => String(holiday.date).slice(0, 10)));
  let count = 0;
  const date = moment(startDate);
  const end = moment(endDate);
  while (date.isSameOrBefore(end, "day")) {
    if (date.isoWeekday() <= 5 && !holidayDates.has(date.format("YYYY-MM-DD"))) count++;
    date.add(1, "day");
  }
  return count;
}

function activeStudentWhere(extra = {}) {
  return {
    isActive: true,
    status: "Active",
    ...extra
  };
}

function isGraduatingClass(cls) {
  return Boolean(
    cls &&
    String(cls.name || "").trim().toLowerCase() === "year 13" &&
    cls.department &&
    String(cls.department.code || "").toLowerCase() === "secondary",
  );
}

function studentWhereForClass(cls, extra = {}) {
  return {
    ...(isGraduatingClass(cls) ? {
        status: {
          $in: ["Active", "Graduated"]
        }
      } :
      activeStudentWhere()),
    ...extra,
  };
}

async function graduatedStudentWhere(extra = {}) {
  const classes = await Class.findAll({
    include: [{
      model: Department,
      as: "department"
    }],
  });
  const graduatingClassIds = classes
    .filter(isGraduatingClass)
    .map((cls) => cls.id);
  const legacyGraduates = graduatingClassIds.length ?
    [{
      isActive: false,
      status: {
        $ne: "Deleted"
      },
      classId: {
        $in: graduatingClassIds
      }
    }] :
    [];

  return {
    $or: [{
      status: "Graduated"
    }, ...legacyGraduates],
    ...extra,
  };
}

async function archiveStudentForRestore(student, transaction) {
  const snapshot = {
    fullName: student.fullName,
    gender: student.gender,
    classId: student.classId,
    streamId: student.streamId || null,
    previousStatus: student.status || "Active",
    previousIsActive: Boolean(student.isActive),
    deletedAt: new Date(),
  };
  const [archivedStudent, created] = await DeletedStudent.findOrCreate({
    where: {
      studentId: student.id
    },
    defaults: {
      studentId: student.id,
      ...snapshot
    },
    transaction,
  });
  if (!created) await archivedStudent.update(snapshot, {
    transaction
  });
  await student.update({
    isActive: false,
    status: "Deleted"
  }, {
    transaction
  });
}

async function studentStatusWhere(status, classId) {
  if (status === "Graduated") {
    return graduatedStudentWhere(classId ? {
      classId
    } : {});
  }
  if (status === "Moved") {
    return {
      isActive: true,
      status: "Moved",
      ...(classId ? {
        classId
      } : {})
    };
  }
  return activeStudentWhere(classId ? {
    classId
  } : {});
}

function reportDepartmentId(req) {
  const teacher = req.session.teacher;
  return teacher && teacher.role === "head_of_department" ?
    teacher.departmentId :
    null;
}

async function reportClassIsAllowed(req, classId) {
  const departmentId = reportDepartmentId(req);
  if (!departmentId) return true;
  const cls = await Class.findById(classId);
  return !!cls && String(cls.departmentId) === String(departmentId);
}

async function validateUniqueSubjectForClass(classId, name, subjectId = null) {
  const trimmedName = String(name || "").trim();
  if (!trimmedName) throw new Error("Subject name is required");

  const parsedClassId = parseInt(classId, 10);
  if (!parsedClassId) throw new Error("Please select a valid class");

  const existingSubjects = await Subject.findAll({
    where: {
      classId: parsedClassId
    },
  });
  const normalizedName = trimmedName.toLowerCase();
  const duplicate = existingSubjects.find((subject) => {
    if (subjectId && parseInt(subject.id, 10) === parseInt(subjectId, 10))
      return false;
    return (subject.name || "").trim().toLowerCase() === normalizedName;
  });

  if (duplicate) {
    throw new Error(`Subject "${trimmedName}" already exists in this class`);
  }

  return trimmedName;
}

async function resolvePromotionTargetClass(
  currentClassId,
  requestedTargetClassId,
) {
  if (requestedTargetClassId) return parseInt(requestedTargetClassId, 10);
  const currentClass = await Class.findById(currentClassId);
  if (!currentClass) return null;
  if (currentClass.nextClassId) return parseInt(currentClass.nextClassId, 10);

  const currentName = (currentClass.name || "").trim();
  const numberMatch = currentName.match(/(\d+)/);
  if (!numberMatch) return null;

  const currentNumber = parseInt(numberMatch[1], 10);
  const prefix = currentName.slice(0, numberMatch.index).trim();
  const suffix = currentName
    .slice(numberMatch.index + numberMatch[0].length)
    .trim();
  const sameDepartmentClasses = await Class.findAll({
    where: {
      departmentId: currentClass.departmentId
    },
  });

  const nextClass = sameDepartmentClasses.find((cls) => {
    const clsName = (cls.name || "").trim();
    const clsMatch = clsName.match(/(\d+)/);
    if (!clsMatch) return false;
    const clsNumber = parseInt(clsMatch[1], 10);
    const clsPrefix = clsName.slice(0, clsMatch.index).trim();
    const clsSuffix = clsName.slice(clsMatch.index + clsMatch[0].length).trim();
    return (
      clsNumber === currentNumber + 1 &&
      clsPrefix === prefix &&
      clsSuffix === suffix
    );
  });

  return nextClass ? nextClass.id : null;
}

async function promoteStudents(studentsOrClassId, targetClassId, options = {}) {
  const {
    streamId = null, status = "Active"
  } = options;
  const where = {
    isActive: true,
    status: "Active"
  };

  if (Array.isArray(studentsOrClassId)) {
    where.id = {
      $in: studentsOrClassId
    };
  } else {
    where.classId = studentsOrClassId;
  }

  const updateData = {
    classId: targetClassId,
    streamId: streamId || null,
    status,
  };
  return Student.update(updateData, {
    where
  });
}

async function promoteStudentsForYearTransition(previousCurrentYearId) {
  if (!previousCurrentYearId) return {
    promoted: 0
  };

  const classes = await Class.findAll();
  const promoted = [];

  for (const cls of classes) {
    const currentClass = await Class.findById(cls.id, {
      include: [{
        model: Department,
        as: "department"
      }],
    });
    if (isGraduatingClass(currentClass)) {
      const students = await Student.findAll({
        where: activeStudentWhere({
          classId: cls.id
        }),
      });
      if (!students.length) continue;
      await Student.update({
        isActive: false,
        status: "Graduated"
      }, {
        where: activeStudentWhere({
          classId: cls.id
        })
      }, );
      promoted.push({
        classId: cls.id,
        targetClassId: null,
        count: students.length,
        graduated: true,
      });
      continue;
    }
    const targetClassId = await resolvePromotionTargetClass(cls.id, null);
    if (!targetClassId) continue;

    const students = await Student.findAll({
      where: activeStudentWhere({
        classId: cls.id
      }),
    });

    if (!students.length) continue;

    await promoteStudents(cls.id, targetClassId, {
      streamId: null,
      status: "Active",
    });
    promoted.push({
      classId: cls.id,
      targetClassId,
      count: students.length
    });
  }

  return {
    promoted,
    previousCurrentYearId
  };
}

// ── Helper: paginate ───────────────────────────────────────────────────────────
function paginate(query, page, limit = 15) {
  const p = parseInt(page) || 1;
  return {
    ...query,
    limit,
    offset: (p - 1) * limit
  };
}

// ── Dashboard ──────────────────────────────────────────────────────────────────
router.get("/dashboard", async (req, res) => {
  // Safe defaults — always defined so the view never crashes
  const defaults = {
    title: "Admin Dashboard",
    totalStudents: 0,
    totalGraduated: 0,
    totalTeachers: 0,
    totalClasses: 0,
    totalDepts: 0,
    classes: [],
    attendanceData: [],
    currentYear: null,
    academicYears: [],
    admin: req.session && req.session.admin ? req.session.admin : {},
    error: [],
    success: [],
  };

  try {
    const currentYear = await getCurrentYear();

    const [
      totalStudents,
      totalGraduated,
      totalTeachers,
      totalClasses,
      totalDepts,
      classes,
      academicYears,
    ] = await Promise.all([
      Student.count({
        where: activeStudentWhere()
      }),
      graduatedStudentWhere().then((where) => Student.count({
        where
      })),
      Teacher.count({
        where: {
          isActive: true
        }
      }),
      Class.count(),
      Department.count(),
      Class.findAll({
        include: [{
            model: Department,
            as: "department"
          },
          {
            model: Student,
            as: "students",
            where: activeStudentWhere(),
            required: false,
          },
        ],
      }),
      AcademicYear.findAll({
        include: [{
          model: Term,
          as: "terms"
        }],
        order: [
          ["startDate", "DESC"]
        ],
      }),
    ]);

    // Build student enrollment per class for pie chart
    const attendanceData = classes.map((cls) => ({
      name: cls.name,
      total: cls.students ? cls.students.length : 0,
    }));

    // Safe flash read
    let flashError = [],
      flashSuccess = [];
    try {
      flashError = req.flash("error") || [];
    } catch (e) {}
    try {
      flashSuccess = req.flash("success") || [];
    } catch (e) {}

    res.render("admin/dashboard", {
      ...defaults,
      totalStudents,
      totalGraduated,
      totalTeachers,
      totalClasses,
      totalDepts,
      classes,
      attendanceData,
      currentYear,
      academicYears,
      admin: req.session.admin,
      error: flashError,
      success: flashSuccess,
    });
  } catch (err) {
    console.error("Dashboard error:", err.message);
    let flashError = [err.message];
    try {
      flashError = [err.message, ...(req.flash("error") || [])];
    } catch (e) {}
    res.render("admin/dashboard", {
      ...defaults,
      error: flashError
    });
  }
});

// ── Academic Years ────────────────────────────────────────────────────────────
router.get("/academic-years", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const {
    count,
    rows: years
  } = await AcademicYear.findAndCountAll({
    include: [{
      model: Term,
      as: "terms"
    }],
    order: [
      ["startDate", "DESC"]
    ],
    limit,
    offset: (page - 1) * limit,
  });
  res.render("admin/academic-years", {
    title: "Academic Years",
    years,
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session.admin,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/academic-years", async (req, res) => {
  try {
    const {
      name,
      startDate,
      endDate,
      isCurrent
    } = req.body;
    if (isCurrent)
      await AcademicYear.update({
        isCurrent: false
      }, {
        where: {}
      });
    await AcademicYear.create({
      name,
      startDate,
      endDate,
      isCurrent: !!isCurrent,
    });
    req.flash("success", "Academic year created");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/academic-years");
});

router.post("/academic-years/:id/set-current", async (req, res) => {
  try {
    const previousCurrentYear = await getCurrentYear();
    await AcademicYear.update({
      isCurrent: false
    }, {
      where: {}
    });
    await AcademicYear.update({
      isCurrent: true
    }, {
      where: {
        id: req.params.id
      }
    }, );

    if (
      previousCurrentYear &&
      String(previousCurrentYear.id) !== String(req.params.id)
    ) {
      const transition = await promoteStudentsForYearTransition(
        previousCurrentYear.id,
      );
      if (transition.promoted.length) {
        req.flash(
          "success",
          `Current academic year updated and ${transition.promoted.reduce((sum, item) => sum + item.count, 0)} student(s) promoted to the next class.`,
        );
      } else {
        req.flash("success", "Current academic year updated");
      }
    } else {
      req.flash("success", "Current academic year updated");
    }
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/academic-years");
});

router.post("/academic-years/:id/delete", async (req, res) => {
  try {
    await AcademicYear.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Academic year deleted");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/academic-years");
});

// ── Terms ─────────────────────────────────────────────────────────────────────
router.post("/terms", async (req, res) => {
  try {
    const {
      academicYearId,
      name,
      startDate,
      endDate
    } = req.body;
    await Term.create({
      academicYearId,
      name,
      startDate,
      endDate,
      isOpen: true,
    });
    req.flash("success", "Term added");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/academic-years");
});

router.post("/terms/:id/toggle", async (req, res) => {
  try {
    const term = await Term.findById(req.params.id);
    await term.update({
      isOpen: !term.isOpen
    });
    req.flash("success", `Term ${term.isOpen ? "opened" : "closed"}`);
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/academic-years");
});

router.post("/terms/:id/delete", async (req, res) => {
  try {
    await Term.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Term deleted");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/academic-years");
});

// ── Departments ────────────────────────────────────────────────────────────────
router.get("/departments", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const {
    count,
    rows: departments
  } = await Department.findAndCountAll({
    include: [{
        model: Class,
        as: "classes"
      },
      {
        model: Teacher,
        as: "teachers"
      },
    ],
    distinct: true,
    col: "id",
    limit,
    offset: (page - 1) * limit,
  });
  res.render("admin/departments", {
    title: "Departments",
    departments,
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session.admin,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/departments", async (req, res) => {
  try {
    await Department.create({
      name: req.body.name,
      code: req.body.code
    });
    req.flash("success", "Department created");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/departments");
});

router.post("/departments/:id/delete", async (req, res) => {
  try {
    await Department.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Department deleted");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/departments");
});

router.post("/departments/:id/edit", async (req, res) => {
  try {
    const {
      name,
      code
    } = req.body;
    await Department.update({
      name,
      code
    }, {
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Department updated");
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect("/admin/departments");
});

// ── Teachers ───────────────────────────────────────────────────────────────────
router.get("/teachers", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const search = String(req.query.search || "").trim();
  const teacherWhere = search ? {
    $or: [{
        fullName: {
          $like: `%${search}%`
        }
      },
      {
        phone: {
          $like: `%${search}%`
        }
      },
      {
        email: {
          $like: `%${search}%`
        }
      },
    ],
  } : {};
  const [{
    count,
    rows: teachers
  }, departments] = await Promise.all([
    Teacher.findAndCountAll({
      where: teacherWhere,
      include: [{
        model: Department,
        as: "department"
      }],
      limit,
      offset: (page - 1) * limit,
      order: [
        ["fullName", "ASC"]
      ],
    }),
    Department.findAll(),
  ]);
  res.render("admin/teachers", {
    title: "Teachers",
    teachers,
    departments,
    search,
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session.admin,
    canManagePermissions: Boolean(req.session.admin),
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

const customizablePermissions = {
  reports: "Reports",
  discipline: "Discipline records",
  lesson_plans: "Lesson plans",
  year11: "Year 11 subject options",
  students: "Students",
  assignments: "Assignments",
  attendance: "Attendance",
  marks: "Examinations and marks",
  classes: "Classes",
  streams: "Streams",
  subjects: "Subjects",
  departments: "Departments",
  academic_years: "Academic years and terms",
  timetable: "Timetables",
  holidays: "Public holidays",
  backup: "Database backups",
};
const permissionActions = ["add", "view", "delete", "print", "edit"];

router.get("/teachers/:id/permissions", async (req, res) => {
  try {
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) {
      req.flash("error", "Teacher not found");
      return res.redirect("/admin/teachers");
    }
    let permissions = {};
    if (teacher.customPermissions) {
      try {
        permissions = JSON.parse(teacher.customPermissions);
      } catch (err) {
        throw new Error(`Saved permissions for ${teacher.fullName} are invalid.`);
      }
    }
    res.render("admin/user-permissions", {
      title: "User Permissions",
      teacher: teacher.toJSON(),
      permissions,
      permissionModules: customizablePermissions,
      permissionActions,
      admin: req.session.admin,
      error: req.flash("error"),
      success: req.flash("success"),
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/teachers");
  }
});

router.post("/teachers/:id/permissions", async (req, res) => {
  try {
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) throw new Error("Teacher not found");
    if (req.body.clearCustomPermissions === "1") {
      await teacher.update({
        customPermissions: null
      });
      req.flash("success", `Custom permissions cleared for ${teacher.fullName}.`);
      return res.redirect(`/admin/teachers/${teacher.id}/permissions`);
    }
    const requested = req.body.permissions || {};
    const permissions = {};
    Object.keys(customizablePermissions).forEach((moduleName) => {
      const actions = [].concat(requested[moduleName] || []);
      const validActions = actions.filter((action) => permissionActions.includes(action));
      if (validActions.length) permissions[moduleName] = Array.from(new Set(validActions));
    });
    await teacher.update({
      customPermissions: Object.keys(permissions).length ? JSON.stringify(permissions) : null,
    });
    req.flash("success", `Custom permissions updated for ${teacher.fullName}.`);
    res.redirect(`/admin/teachers/${teacher.id}/permissions`);
  } catch (err) {
    req.flash("error", err.message);
    res.redirect(`/admin/teachers/${req.params.id}/permissions`);
  }
});

// ── Admin: Assign Academician Role ──────────────────────────────────────────
router.post('/teachers/:id/role-academician', async (req, res) => {
  try {
    await Teacher.update({
      role: 'academician'
    }, {
      where: {
        id: req.params.id
      }
    });
    req.flash('success', 'Teacher assigned as Academician successfully.');
  } catch (err) {
    req.flash('error', 'Error: ' + err.message);
  }
  res.redirect('/admin/teachers');
});

router.post("/teachers", async (req, res) => {
  try {
    const {
      fullName,
      phone,
      email,
      departmentId,
      role
    } = req.body;
    // Validate unique email
    const existing = await Teacher.findOne({
      where: {
        email
      }
    });
    if (existing) throw new Error("A teacher with this email already exists");
    const existingPhone = await Teacher.findOne({
      where: {
        phone
      }
    });
    if (existingPhone)
      throw new Error("A teacher with this phone number already exists");
    const dept = await Department.findById(departmentId);
    if (!dept) throw new Error("Invalid department selected");
    const allowedRoles = ["teacher", "class_teacher", "academician", "head_of_department", "principal", "exam_officer"];
    if (!allowedRoles.includes(role || "teacher")) throw new Error("Invalid staff role selected");
    const defaultPassword = phone + dept.code;
    const hash = await bcrypt.hash(defaultPassword, 10);
    await Teacher.create({
      fullName,
      phone,
      email,
      password: hash,
      departmentId,
      role: role || "teacher",
    });
    req.flash(
      "success",
      `Teacher created. Default password: ${defaultPassword}`,
    );
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect("/admin/teachers");
});

// Edit must be defined BEFORE :id/role, :id/toggle etc to avoid Express matching 'edit' as an :id
router.get("/teachers/edit/:id", async (req, res) => {
  try {
    const [teacher, departments] = await Promise.all([
      Teacher.findById(req.params.id, {
        include: [{
          model: Department,
          as: "department"
        }],
      }),
      Department.findAll({
        order: [
          ["name", "ASC"]
        ]
      }),
    ]);
    if (!teacher) {
      req.flash("error", "Teacher not found");
      return res.redirect("/admin/teachers");
    }
    res.render("admin/teacher-edit", {
      title: "Edit Teacher",
      teacher: teacher.toJSON(),
      departments,
      admin: req.session.admin,
      error: req.flash("error"),
      success: req.flash("success"),
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/teachers");
  }
});

router.post("/teachers/edit/:id", async (req, res) => {
  try {
    const {
      fullName,
      phone,
      email,
      departmentId
    } = req.body;
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) throw new Error("Teacher not found");
    // Unique checks excluding self
    const dupEmail = await Teacher.findOne({
      where: {
        email,
        id: {
          $ne: req.params.id
        }
      },
    });
    if (dupEmail) throw new Error("Email is already used by another teacher");
    const dupPhone = await Teacher.findOne({
      where: {
        phone,
        id: {
          $ne: req.params.id
        }
      },
    });
    if (dupPhone)
      throw new Error("Phone number is already used by another teacher");
    await teacher.update({
      fullName,
      phone,
      email,
      departmentId
    });
    req.flash("success", `Teacher "${fullName}" updated successfully`);
    res.redirect("/admin/teachers");
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/teachers/edit/" + req.params.id);
  }
});

router.get("/teachers/view/:id", async (req, res) => {
  try {
    const teacher = await Teacher.findById(req.params.id, {
      include: [{
        model: Department,
        as: "department"
      }],
    });
    if (!teacher) {
      req.flash("error", "Teacher not found");
      return res.redirect("/admin/teachers");
    }
    const currentYear = await getCurrentYear();
    const term =
      req.query.term ||
      (currentYear && currentYear.terms && currentYear.terms[0] ?
        currentYear.terms[0].name :
        "Term 1");
    const year = req.query.year || (currentYear ? currentYear.name : "");
    const timetables = await Timetable.findAll({
      where: {
        teacherId: teacher.id,
        term,
        academicYear: year
      },
      include: [{
        model: Subject,
        as: "subject",
        include: [{
          model: Class,
          as: "class"
        }],
      }, ],
      order: [
        ["day", "ASC"],
        ["startTime", "ASC"],
      ],
    });
    const teacherSubjects = await TeacherSubject.findAll({
      where: {
        teacherId: teacher.id
      },
      include: [{
          model: Subject,
          as: "subject"
        },
        {
          model: Class,
          as: "class",
          include: [{
            model: Department,
            as: "department"
          }]
        },
      ],
      order: [
        ["id", "ASC"]
      ],
    });
    const assignedSubjectGroups = [];
    teacherSubjects.forEach((assignment) => {
      const classRecord = assignment.class;
      const classId = classRecord ? classRecord.id : "unassigned";
      let group = assignedSubjectGroups.find(
        (item) => String(item.id) === String(classId),
      );
      if (!group) {
        group = {
          id: classId,
          name: classRecord ? classRecord.name : "Unassigned Class",
          department: classRecord && classRecord.department ?
            classRecord.department.name : "-",
          assignments: [],
        };
        assignedSubjectGroups.push(group);
      }
      group.assignments.push(assignment);
    });
    assignedSubjectGroups.sort((a, b) => a.name.localeCompare(b.name));
    const timetableDays = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"];
    const timetableSlots = [{
        label: "08:05 - 08:50",
        start: "08:05"
      },
      {
        label: "08:55 - 09:40",
        start: "08:55"
      },
      {
        label: "09:45 - 10:30",
        start: "09:45"
      },
      {
        label: "BREAK",
        break: true,
        note: "10:30 - 11:00"
      },
      {
        label: "11:00 - 11:45",
        start: "11:00"
      },
      {
        label: "11:45 - 12:30",
        start: "11:45"
      },
      {
        label: "BREAK",
        break: true,
        note: "12:30 - 13:15"
      },
      {
        label: "13:15 - 14:00",
        start: "13:15"
      },
      {
        label: "14:05 - 14:50",
        start: "14:05"
      },
    ];
    const substituteRequests = await SubstituteRequest.findAll({
      where: {
        $or: [{
          requesterTeacherId: teacher.id
        }, {
          substituteTeacherId: teacher.id
        }]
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
          }]
        },
      ],
      order: [
        ["createdAt", "DESC"]
      ],
    });
    res.render("admin/teacher-view", {
      title: "Teacher Profile",
      teacher: teacher.toJSON(),
      timetables,
      teacherSubjects,
      assignedSubjectGroups,
      timetableDays,
      timetableSlots,
      substituteRequests,
      admin: req.session.admin,
      error: req.flash("error"),
      success: req.flash("success"),
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/teachers");
  }
});

router.post("/teachers/:id/role", async (req, res) => {
  try {
    const allowedRoles = ["teacher", "class_teacher", "academician", "head_of_department", "principal", "exam_officer", "admin"];
    const role = String(req.body.role || "").trim();
    if (!allowedRoles.includes(role)) throw new Error("Invalid teacher role selected");
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) throw new Error("Teacher not found");
    const [updatedRows] = await Teacher.update({
      role
    }, {
      where: {
        id: teacher.id
      }
    }, );
    if (!updatedRows) throw new Error("No teacher record was updated");
    const savedTeacher = await Teacher.findById(teacher.id);
    if (!savedTeacher || savedTeacher.role !== role) {
      throw new Error(`The database did not retain role "${role}"`);
    }
    req.flash("success", `${savedTeacher.fullName}'s role updated to ${role.replace("_", " ")}.`);
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/teachers");
});

router.post("/teachers/:id/revoke-role", async (req, res) => {
  try {
    await Teacher.update({
      role: "teacher"
    }, {
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Role revoked");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/teachers");
});

router.post("/teachers/:id/toggle", async (req, res) => {
  try {
    const teacher = await Teacher.findById(req.params.id);
    await teacher.update({
      isActive: !teacher.isActive
    });
    req.flash(
      "success",
      `Teacher ${teacher.isActive ? "activated" : "deactivated"}`,
    );
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/teachers");
});

router.post("/teachers/:id/delete", async (req, res) => {
  const transaction = await require("../config/database").transaction();
  try {
    const teacher = await Teacher.findById(req.params.id, {
      transaction
    });
    if (!teacher) throw new Error("Teacher not found");

    await Promise.all([
      TeacherClass.destroy({
        where: {
          teacherId: teacher.id
        },
        transaction
      }),
      TeacherSubject.destroy({
        where: {
          teacherId: teacher.id
        },
        transaction
      }),
      Timetable.destroy({
        where: {
          teacherId: teacher.id
        },
        transaction
      }),
      ReportComment.destroy({
        where: {
          teacherId: teacher.id
        },
        transaction
      }),
      Attendance.destroy({
        where: {
          takenBy: teacher.id
        },
        transaction
      }),
      Mark.destroy({
        where: {
          enteredBy: teacher.id
        },
        transaction
      }),
    ]);
    await teacher.destroy({
      transaction
    });
    await transaction.commit();
    req.flash("success", `Teacher "${teacher.fullName}" deleted successfully`);
  } catch (err) {
    await transaction.rollback();
    req.flash("error", "Error deleting teacher: " + err.message);
  }
  res.redirect("/admin/teachers");
});

// ── Admin attendance entry ─────────────────────────────────────────────────────
router.get("/attendance", async (req, res) => {
  const classes = await Class.findAll({
    include: [{
      model: Department,
      as: "department"
    }],
    order: [
      ["name", "ASC"]
    ],
  });
  const streams = await Stream.findAll({
    order: [
      ["name", "ASC"]
    ]
  });
  const classStreamMap = {};
  streams.forEach((stream) => {
    if (!classStreamMap[stream.classId]) classStreamMap[stream.classId] = [];
    classStreamMap[stream.classId].push(stream.toJSON());
  });
  const today = moment().format("YYYY-MM-DD");
  const requestedDate = req.query.date || today;
  const date = moment(requestedDate, "YYYY-MM-DD", true).isValid() &&
    requestedDate <= today ? requestedDate : today;
  const selectedClass = req.query.classId ?
    await Class.findById(req.query.classId, {
      include: [{
        model: Department,
        as: "department"
      }],
    }) :
    null;
  const selectedStream = req.query.streamId ?
    await Stream.findById(req.query.streamId) :
    null;
  const validSelectedStream =
    selectedStream && selectedClass && selectedStream.classId === selectedClass.id ?
    selectedStream :
    null;
  let students = [];
  if (selectedClass) {
    const where = activeStudentWhere({
      classId: selectedClass.id
    });
    if (validSelectedStream) where.streamId = validSelectedStream.id;
    const existing = await Attendance.findAll({
      where: {
        classId: selectedClass.id,
        date
      },
    });
    students = await Student.findAll({
      where,
      include: [{
        model: Stream,
        as: "stream"
      }],
      order: [
        ["fullName", "ASC"]
      ],
    });
    students = students.map((student) => ({
      ...student.toJSON(),
      existingStatus: (existing.find((record) => record.studentId === student.id) || {})
        .status || null,
    }));
  }
  res.render("admin/attendance", {
    title: "Admin Attendance",
    classes,
    classStreamMap,
    students,
    selectedClass,
    selectedStream: validSelectedStream,
    selectedClassId: req.query.classId || "",
    selectedStreamId: req.query.streamId || "",
    date,
    today,
    admin: req.session.admin,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/attendance/submit", async (req, res) => {
  try {
    const {
      classId,
      streamId,
      date
    } = req.body;
    const today = moment().format("YYYY-MM-DD");
    if (!moment(date, "YYYY-MM-DD", true).isValid() || date > today) {
      throw new Error("Attendance date must be today or an earlier date");
    }
    const where = activeStudentWhere({
      classId
    });
    if (streamId) where.streamId = streamId;
    const students = await Student.findAll({
      where
    });
    for (const student of students) {
      const status = req.body[`status_${student.id}`];
      if (["present", "absent", "sick"].includes(status)) {
        await Attendance.upsert({
          studentId: student.id,
          classId,
          date,
          status,
          takenBy: req.session.admin.id,
        });
      }
    }
    req.flash("success", "Attendance saved successfully");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect(`/admin/attendance?classId=${req.body.classId}&streamId=${req.body.streamId || ""}&date=${req.body.date || ""}`);
});

// ── Admin marks entry ───────────────────────────────────────────────────────────
router.get("/marks", async (req, res) => {
  const currentYear = await getCurrentYear();
  const [departments, classes, subjects, classSubjects, teacherSubjects] = await Promise.all([
    Department.findAll({
      order: [
        ["name", "ASC"]
      ]
    }),
    Class.findAll({
      include: [{
        model: Department,
        as: "department"
      }],
      order: [
        ["name", "ASC"]
      ]
    }),
    Subject.findAll({
      order: [
        ["name", "ASC"]
      ]
    }),
    ClassSubject.findAll({
      include: [{
        model: Subject,
        as: "subject"
      }],
    }).catch(() => []),
    TeacherSubject.findAll({
      include: [{
        model: Subject,
        as: "subject"
      }],
    }).catch(() => []),
  ]);
  const classSubjectMap = {};
  subjects.forEach((subject) => {
    if (!subject.classId) return;
    const key = String(subject.classId);
    if (!classSubjectMap[key]) classSubjectMap[key] = [];
    classSubjectMap[key].push({
      id: subject.id,
      name: subject.name,
    });
  });
  (classSubjects || []).forEach((cs) => {
    if (cs.classId && cs.subject) {
      const key = String(cs.classId);
      if (!classSubjectMap[key]) classSubjectMap[key] = [];
      if (!classSubjectMap[key].some((s) => s.id === cs.subject.id)) {
        classSubjectMap[key].push({
          id: cs.subject.id,
          name: cs.subject.name,
        });
      }
    }
  });
  (teacherSubjects || []).forEach((ts) => {
    if (ts.classId && ts.subject) {
      const key = String(ts.classId);
      if (!classSubjectMap[key]) classSubjectMap[key] = [];
      if (!classSubjectMap[key].some((s) => s.id === ts.subject.id)) {
        classSubjectMap[key].push({
          id: ts.subject.id,
          name: ts.subject.name,
        });
      }
    }
  });
  const selectedClass = req.query.classId ?
    await Class.findById(req.query.classId, {
      include: [{
        model: Department,
        as: "department"
      }]
    }) :
    null;
  const selectedSubject = req.query.subjectId ?
    await Subject.findById(req.query.subjectId) :
    null;
  const term =
    req.query.term ||
    (currentYear && currentYear.terms && currentYear.terms[0] ?
      currentYear.terms[0].name :
      "Term 1");
  const year = req.query.year || (currentYear ? currentYear.name : "2024/2025");
  const deptCode = selectedClass && selectedClass.department ? selectedClass.department.code : "";
  const className = selectedClass ? selectedClass.name : "";
  const subjectName = selectedSubject ? selectedSubject.name : "";
  const isArtDesign = isArtDesignSenior(subjectName, className, deptCode);
  const isArtDesignJuniorMode = isArtDesignJunior(subjectName, className, deptCode);
  const isArtPrimary = isArtDesignPrimary(subjectName, className, deptCode);
  const isPrimary = isPrimaryClass(className, deptCode);

  let students = [];
  let existingMarks = {};
  if (selectedClass && selectedSubject) {
    students = await Student.findAll({
      where: activeStudentWhere({
        classId: selectedClass.id
      }),
      include: [{
        model: Stream,
        as: "stream"
      }],
      order: [
        ["fullName", "ASC"]
      ],
    });
    students = await filterStudentsForSubject(students, selectedClass, selectedSubject);
    const marks = await Mark.findAll({
      where: {
        classId: selectedClass.id,
        subjectId: selectedSubject.id,
        term,
        academicYear: year
      },
    });
    marks.forEach((mark) => {
      const markObj = mark.toJSON ? mark.toJSON() : mark;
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
  res.render("admin/marks", {
    title: "Admin Marks",
    departments,
    classes,
    classSubjectMap,
    students,
    selectedClass,
    selectedSubject,
    existingMarks,
    term,
    year,
    currentYear,
    deptCode,
    isArtDesign,
    isArtDesignJunior: isArtDesignJuniorMode,
    isArtDesignPrimary: isArtPrimary,
    isPrimary,
    ART_MAX,
    selectedClassId: req.query.classId || "",
    selectedSubjectId: req.query.subjectId || "",
    admin: req.session.admin,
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
      section
    } = req.body;
    const subject = await Subject.findById(subjectId);
    const cls = await Class.findById(classId, {
      include: [{
        model: Department,
        as: "department"
      }]
    });
    if (!subject || !cls || String(subject.classId) !== String(classId)) {
      throw new Error("The selected subject does not belong to the selected class");
    }
    const deptCode = cls && cls.department ? cls.department.code : "";
    const isArtSenior = isArtDesignSenior(subject.name, cls.name, deptCode);
    const isArtJunior = isArtDesignJunior(subject.name, cls.name, deptCode);
    const isArtPrimary = isArtDesignPrimary(subject.name, cls.name, deptCode);
    const isPrimary = isPrimaryClass(cls.name, deptCode);

    const students = await Student.findAll({
      where: activeStudentWhere({
        classId
      })
    });
    const validIds = new Set(students.map((student) => String(student.id)));
    const enteredBy = req.session.admin.id;

    const studentIds = Object.keys(req.body)
      .filter((key) => (section === "fe" ? key.startsWith("fe_") : key.startsWith("hw_")))
      .map((key) => key.replace(section === "fe" ? "fe_" : "hw_", ""))
      .filter((id) => validIds.has(String(id)));

    if (section === "fe") {
      if (isArtSenior && studentIds.some((studentId) => {
          const score = Number(req.body[`fe_${studentId}`]);
          return Number.isFinite(score) && score > 144;
        })) {
        req.flash("error", "Art & Design final exam marks cannot exceed 144. Please correct the score and try again.");
        return res.redirect(`/admin/marks?classId=${classId}&subjectId=${subjectId}&term=${term}&year=${academicYear}`);
      }
      for (const studentId of studentIds) {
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
            academicYear
          },
          defaults: {
            homework: 0,
            groupWork: 0,
            quiz: 0,
            classWork: 0,
            unitTest: 0,
            totalScore: 0,
            grade: "F",
            enteredBy
          },
        });
        await mark.update({
          finalExam,
          finalExamMax,
          enteredBy
        });
      }
    } else if (isArtSenior) {
      // ── Art & Design Senior (Year 10 & 11 Secondary): validate <= 72, auto-fill final report ──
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
          return res.redirect(`/admin/marks?classId=${classId}&subjectId=${subjectId}&term=${term}&year=${academicYear}`);
        }
      }

      for (const studentId of studentIds) {
        const homework = parseScoreInput(req.body[`hw_${studentId}`]);
        const groupWork = parseScoreInput(req.body[`gw_${studentId}`]);
        const quiz = parseScoreInput(req.body[`qz_${studentId}`]);
        const classWork = parseScoreInput(req.body[`cw_${studentId}`]);
        const unitTest = parseScoreInput(req.body[`ut_${studentId}`]);
        const totalScore = Math.round((homework + groupWork + quiz + classWork + unitTest) * 10) / 10;
        const grade = artGrade(totalScore);

        const existingMark = await Mark.findOne({
          where: {
            studentId,
            subjectId,
            classId,
            term,
            academicYear
          },
        });
        const finalExam =
          existingMark && existingMark.finalExam != null && existingMark.finalExam !== existingMark.totalScore ?
          existingMark.finalExam :
          totalScore;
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
          enteredBy
        });
      }
    } else if (isArtJunior) {
      // ── Art & Design Junior (Year 7, 8, 9 Secondary): summation out of 100 ──
      for (const studentId of studentIds) {
        const {
          sum
        } = calculateArtJuniorScore({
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
            `/admin/marks?classId=${classId}&subjectId=${subjectId}&term=${term}&year=${academicYear}`,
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
          enteredBy
        });
      }
    } else if (isArtPrimary) {
      // ── Primary department (Stage 1 to 6) Art & Design: summation to 100, pass mark 50, converted to 50% for FE ──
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
          return res.redirect(`/admin/marks?classId=${classId}&subjectId=${subjectId}&term=${term}&year=${academicYear}`);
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
          where: {
            studentId,
            subjectId,
            classId,
            term,
            academicYear
          },
        });
        const finalExam =
          existingMark && existingMark.finalExam != null && existingMark.finalExam !== Math.round(((existingMark.totalScore || 0) * 0.5) * 10) / 10 ?
          existingMark.finalExam :
          convertedFe;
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
          enteredBy
        });
      }
    } else {
      // ── Regular CA (Primary other subjects & Secondary other subjects) ──
      for (const studentId of studentIds) {
        const marks = {
          homework: parseScoreInput(req.body[`hw_${studentId}`]),
          groupWork: parseScoreInput(req.body[`gw_${studentId}`]),
          quiz: parseScoreInput(req.body[`qz_${studentId}`]),
          classWork: parseScoreInput(req.body[`cw_${studentId}`]),
          unitTest: parseScoreInput(req.body[`ut_${studentId}`]),
        };
        const method = req.body[`method_${studentId}`] || "weighted";
        const totalScore = calculateScore(marks, method);
        const grade = getGrade(totalScore);
        await Mark.upsert({
          studentId,
          subjectId,
          classId,
          term,
          academicYear,
          ...marks,
          gradingMethod: method,
          totalScore,
          grade,
          enteredBy
        });
      }
    }
    req.flash("success", section === "fe" ? "Final Exam marks saved" : "Marks saved successfully");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect(`/admin/marks?classId=${req.body.classId}&subjectId=${req.body.subjectId}&term=${req.body.term}&year=${req.body.academicYear}`);
});


// ── Classes ────────────────────────────────────────────────────────────────────
router.get("/classes", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const [{
    count,
    rows: classes
  }, departments] = await Promise.all([
    Class.findAndCountAll({
      include: [{
          model: Department,
          as: "department"
        },
        {
          model: Stream,
          as: "streams"
        },
        {
          model: Student,
          as: "students",
          where: activeStudentWhere(),
          required: false,
        },
      ],
      // The joins above are needed for the row details, but the badge must
      // count distinct class records rather than joined stream/student rows.
      distinct: true,
      col: "id",
      limit,
      offset: (page - 1) * limit,
    }),
    Department.findAll(),
  ]);
  res.render("admin/classes", {
    title: "Classes",
    classes,
    departments,
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session.admin,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/classes", async (req, res) => {
  try {
    await Class.create({
      name: req.body.name,
      departmentId: req.body.departmentId,
    });
    req.flash("success", "Class created");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/classes");
});

router.post("/classes/:id/delete", async (req, res) => {
  try {
    await Class.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Class deleted");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/classes");
});

router.post("/classes/:id/edit", async (req, res) => {
  try {
    const {
      name,
      departmentId
    } = req.body;
    await Class.update({
      name,
      departmentId
    }, {
      where: {
        id: req.params.id
      }
    }, );
    req.flash("success", "Class updated");
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect("/admin/classes");
});

// ── Streams ────────────────────────────────────────────────────────────────────
router.get("/streams", async (req, res) => {
  const [classes, totalStreams] = await Promise.all([
    Class.findAll({
      include: [{
          model: Department,
          as: "department"
        },
        {
          model: Stream,
          as: "streams"
        },
      ],
      order: [
        ["name", "ASC"],
        [{
          model: Stream,
          as: "streams"
        }, "name", "ASC"],
      ],
    }),
    Stream.count(),
  ]);
  res.render("admin/streams", {
    title: "Streams",
    classes,
    totalStreams,
    pagination: {
      page: 1,
      pages: 1,
      total: totalStreams
    },
    admin: req.session.admin,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/streams", async (req, res) => {
  try {
    await Stream.create({
      name: req.body.name,
      classId: req.body.classId
    });
    req.flash("success", "Stream created");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/streams");
});

router.post("/streams/:id/delete", async (req, res) => {
  try {
    await Stream.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Stream deleted");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/streams");
});

router.post("/streams/:id/edit", async (req, res) => {
  try {
    const {
      name,
      classId
    } = req.body;
    await Stream.update({
      name,
      classId
    }, {
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Stream updated");
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect("/admin/streams");
});


// ── Subjects ───────────────────────────────────────────────────────────────────
router.get("/subjects", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const departments = await Department.findAll({
    order: [
      ["name", "ASC"]
    ]
  });

  // Filter by dept → class cascade
  const selectedDeptId = req.query.deptId || "";
  const selectedClassId = req.query.classId || "";

  let classes = [];
  if (selectedDeptId) {
    classes = await Class.findAll({
      where: {
        departmentId: selectedDeptId
      },
      include: [{
        model: Department,
        as: "department"
      }],
    });
  }

  // Build subject query with optional class filter
  const subjectWhere = {};
  if (selectedClassId) subjectWhere.classId = selectedClassId;
  else if (selectedDeptId && classes.length) {
    subjectWhere.classId = classes.map((c) => c.id);
  }

  const {
    count,
    rows: subjects
  } = await Subject.findAndCountAll({
    where: Object.keys(subjectWhere).length ? subjectWhere : {},
    include: [{
      model: Class,
      as: "class",
      include: [{
        model: Department,
        as: "department"
      }],
    }, ],
    order: [
      ["name", "ASC"]
    ],
    limit,
    offset: (page - 1) * limit,
  });

  // For the form: all classes if no dept selected, filtered if dept selected
  const allClasses = await Class.findAll({
    include: [{
      model: Department,
      as: "department"
    }],
    order: [
      ["name", "ASC"]
    ],
  });

  // Build dept→classes map for cascade JS
  const deptClassMap = {};
  allClasses.forEach((c) => {
    const did = c.departmentId;
    if (!deptClassMap[did]) deptClassMap[did] = [];
    deptClassMap[did].push({
      id: c.id,
      name: c.name
    });
  });

  // ── Group subjects compactly under each Class ─────────────────────────────
  const classGroupMap = {};
  subjects.forEach((subject) => {
    const cls = subject.class;
    const classId = cls ? cls.id : "unassigned";
    const className = cls ? cls.name : "Unassigned Class";
    const deptCode = cls && cls.department ? cls.department.code : "";

    if (!classGroupMap[classId]) {
      classGroupMap[classId] = {
        className,
        deptCode,
        subjects: [],
      };
    }
    classGroupMap[classId].subjects.push(subject);
  });
  const groupedSubjects = Object.values(classGroupMap);

  let se = [],
    ss = [];
  try {
    se = req.flash("error") || [];
  } catch (e2) {}
  try {
    ss = req.flash("success") || [];
  } catch (e2) {}

  res.render("admin/subjects", {
    title: "Subjects",
    subjects: subjects || [],
    groupedSubjects,
    departments: departments || [],
    classes: classes || [],
    allClasses: allClasses || [],
    deptClassMap: deptClassMap || {},
    selectedDeptId: selectedDeptId || "",
    selectedClassId: selectedClassId || "",
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session && req.session.admin ? req.session.admin : {},
    error: se,
    success: ss,
  });
});

router.post("/subjects", async (req, res) => {
  try {
    const cleanedName = await validateUniqueSubjectForClass(
      req.body.classId,
      req.body.name,
    );
    await Subject.create({
      name: cleanedName,
      classId: req.body.classId
    });
    req.flash("success", "Subject created");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/subjects");
});

router.post("/subjects/:id/delete", async (req, res) => {
  try {
    await Subject.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Subject deleted");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/subjects");
});

router.post("/subjects/:id/edit", async (req, res) => {
  try {
    const {
      name,
      classId
    } = req.body;
    const cleanedName = await validateUniqueSubjectForClass(
      classId,
      name,
      req.params.id,
    );
    await Subject.update({
      name: cleanedName,
      classId
    }, {
      where: {
        id: req.params.id
      }
    }, );
    req.flash("success", "Subject updated");
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect("/admin/subjects");
});

// ── Students ───────────────────────────────────────────────────────────────────
router.get("/students", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const selectedDeptId = req.query.deptId || "";
  const selectedClassId = req.query.classId || "";
  const selectedStatus = req.query.status || "Active";
  const searchQuery = req.query.search || "";

  let deptRows = [],
    classRows = [],
    streamRows = [];
  try {
    deptRows = await Department.findAll({
      order: [
        ["name", "ASC"]
      ]
    });
  } catch (e) {
    console.error("students dept error:", e.message);
  }
  try {
    classRows = await Class.findAll({
      include: [{
        model: Department,
        as: "department"
      }],
      order: [
        ["name", "ASC"]
      ],
    });
  } catch (e) {
    console.error("students class error:", e.message);
  }
  try {
    streamRows = await Stream.findAll({
      order: [
        ["name", "ASC"]
      ]
    });
  } catch (e) {
    console.error("students stream error:", e.message);
  }

  // Convert to plain objects so Pug can access all fields reliably
  const departments = deptRows.map((d) => d.toJSON());
  const allClasses = classRows.map((c) => c.toJSON());
  const allStreams = streamRows.map((s) => s.toJSON());

  // Build cascade maps — use string keys to match HTML select values
  const deptClassMap = {};
  allClasses.forEach((c) => {
    const key = String(c.departmentId);
    if (!deptClassMap[key]) deptClassMap[key] = [];
    deptClassMap[key].push({
      id: c.id,
      name: c.name
    });
  });
  const classStreamMap = {};
  allStreams.forEach((s) => {
    const key = String(s.classId);
    if (!classStreamMap[key]) classStreamMap[key] = [];
    classStreamMap[key].push({
      id: s.id,
      name: s.name
    });
  });

  // Filter students by dept → class
  const studentWhere = await studentStatusWhere(selectedStatus);
  if (selectedClassId) {
    studentWhere.classId = parseInt(selectedClassId);
  } else if (selectedDeptId) {
    const deptClasses = allClasses
      .filter((c) => String(c.departmentId) === String(selectedDeptId))
      .map((c) => c.id);
    if (deptClasses.length) studentWhere.classId = deptClasses;
  }

  //searchQuery filter
  if (searchQuery) {
    studentWhere.fullName = {
      $like: `%${searchQuery}%`
    };
  }

  let students = [],
    count = 0;
  try {
    const result = await Student.findAndCountAll({
      where: studentWhere,
      include: [{
          model: Class,
          as: "class"
        },
        {
          model: Stream,
          as: "stream"
        },
      ],
      order: [
        ["fullName", "ASC"]
      ],
      limit,
      offset: (page - 1) * limit,
    });
    students = result.rows.map((s) => s.toJSON());
    count = result.count;
  } catch (e) {
    console.error("students fetch error:", e.message);
  }

  let fe = [],
    fs2 = [];
  try {
    fe = req.flash("error") || [];
  } catch (e) {}
  try {
    fs2 = req.flash("success") || [];
  } catch (e) {}

  res.render("admin/students", {
    title: "Students",
    students,
    departments,
    allClasses,
    allStreams,
    deptClassMap,
    classStreamMap,
    selectedDeptId,
    selectedClassId,
    selectedStatus,
    searchQuery,
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session && req.session.admin ? req.session.admin : {},
    error: fe,
    success: fs2,
  });
});

router.get("/students/export", async (req, res) => {
  try {
    const students = await Student.findAll({
      where: activeStudentWhere(),
      include: [{
          model: Class,
          as: "class"
        },
        {
          model: Stream,
          as: "stream"
        },
      ],
      order: [
        ["fullName", "ASC"]
      ],
    });
    const rows = [
      ["Full Name", "Gender", "Class", "Stream", "Status"]
    ];
    students.forEach((s) =>
      rows.push([
        s.fullName || "",
        s.gender || "",
        s.class ? s.class.name : "",
        s.stream ? s.stream.name : "",
        s.status || "",
      ]),
    );
    const csv = rows
      .map((r) =>
        r
        .map((cell) => '"' + String(cell || "").replace(/"/g, '""') + '"')
        .join(","),
      )
      .join("\n");
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", 'attachment; filename="students.csv"');
    res.send(csv);
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/students");
  }
});

// ── Timetable import/export
router.get("/timetables/export", async (req, res) => {
  try {
    const tts = await Timetable.findAll({
      include: [{
          model: Teacher,
          as: "teacher"
        },
        {
          model: Subject,
          as: "subject",
          include: [{
            model: Class,
            as: "class"
          }],
        },
      ],
    });
    const rows = [
      [
        "Teacher",
        "Subject",
        "Class",
        "Day",
        "Start",
        "End",
        "Location",
        "Term",
        "AcademicYear",
      ],
    ];
    tts.forEach((t) =>
      rows.push([
        t.teacher ? t.teacher.fullName : "",
        t.subject ? t.subject.name : "",
        t.subject && t.subject.class ? t.subject.class.name : "",
        t.day,
        t.startTime,
        t.endTime,
        t.location || "",
        t.term,
        t.academicYear,
      ]),
    );
    const csv = rows
      .map((r) =>
        r
        .map((cell) => '"' + String(cell || "").replace(/"/g, '""') + '"')
        .join(","),
      )
      .join("\n");
    res.setHeader("Content-Type", "text/csv");
    res.setHeader(
      "Content-Disposition",
      'attachment; filename="timetables.csv"',
    );
    res.send(csv);
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/teachers");
  }
});

router.post(
  "/timetables/import",
  upload.single("csvFile"),
  async (req, res) => {
    try {
      if (!req.file) throw new Error("No CSV uploaded");
      const content = require("fs").readFileSync(req.file.path, "utf8");
      const lines = content.split(/\r?\n/).filter(Boolean);
      const header = lines
        .shift()
        .split(",")
        .map((h) => h.replace(/"/g, "").trim().toLowerCase());
      // expected: teacher, subject, class, day, start, end, location, term, academicyear
      for (const line of lines) {
        const cols = line.split(",").map((c) => c.replace(/"/g, "").trim());
        const map = {};
        header.forEach((h, i) => (map[h] = cols[i] || ""));
        // find teacher
        const teacher = await Teacher.findOne({
          where: {
            fullName: map["teacher"]
          },
        });
        const subj = await Subject.findOne({
          where: {
            name: map["subject"]
          }
        });
        if (!teacher || !subj) continue; // skip rows we can't resolve
        await Timetable.create({
          teacherId: teacher.id,
          subjectId: subj.id,
          day: map["day"] || "Monday",
          startTime: map["start"] || "08:00:00",
          endTime: map["end"] || "09:00:00",
          location: map["location"] || null,
          term: map["term"] || "",
          academicYear: map["academicyear"] || "",
        });
      }
      try {
        require("fs").unlinkSync(req.file.path);
      } catch (e) {}
      req.flash("success", "Timetables imported");
    } catch (err) {
      if (req.file && req.file.path)
        try {
          require("fs").unlinkSync(req.file.path);
        } catch (e) {}
      req.flash("error", "Import failed: " + err.message);
    }
    res.redirect("/admin/teachers");
  },
);

router.get("/students/export", async (req, res) => {
  try {
    const {
      classId
    } = req.query;

    const studentWhere = activeStudentWhere();
    if (classId) {
      studentWhere.classId = parseInt(classId, 10);
    }

    const students = await Student.findAll({
      where: studentWhere,
      include: [{
          model: Class,
          as: "class"
        },
        {
          model: Stream,
          as: "stream"
        },
      ],
      order: [
        ["fullName", "ASC"]
      ],
    });

    const rows = [
      ["Full Name", "Gender", "Class", "Stream", "Status"]
    ];
    students.forEach((s) =>
      rows.push([
        s.fullName || "",
        s.gender || "",
        s.class ? s.class.name : "",
        s.stream ? s.stream.name : "",
        s.status || "",
      ]),
    );

    const csv = rows
      .map((r) =>
        r
        .map((cell) => '"' + String(cell || "").replace(/"/g, '""') + '"')
        .join(","),
      )
      .join("\n");

    // Dynamic filename based on whether a class filter was applied
    const filename =
      classId && students.length > 0 && students[0].class ?
      `students_${students[0].class.name.replace(/\s+/g, "_")}.csv` :
      "all_students.csv";

    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(csv);
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/students");
  }
});

router.post("/students", async (req, res) => {
  try {
    const {
      fullName,
      gender,
      classId,
      streamId
    } = req.body;
    await Student.create({
      fullName,
      gender,
      classId,
      streamId: streamId || null,
      status: "Active",
      isActive: true,
    });
    req.flash("success", "Student added");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/students");
});

router.post("/students/graduated/:id/delete", async (req, res) => {
  try {
    await sequelize.transaction(async (transaction) => {
      const graduate = await Student.findOne({
        where: await graduatedStudentWhere({
          id: req.params.id
        }),
        transaction,
      });
      if (!graduate) throw new Error("Graduated student not found");
      await archiveStudentForRestore(graduate, transaction);
    });
    req.flash("success", "Graduated student removed");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/students/graduated");
});

router.post("/students/:id/delete", async (req, res) => {
  try {
    await sequelize.transaction(async (transaction) => {
      const student = await Student.findById(req.params.id, {
        transaction
      });
      if (!student) throw new Error("Student not found");
      if (student.status === "Deleted") throw new Error("Student is already deleted");
      await archiveStudentForRestore(student, transaction);
    });
    req.flash("success", "Student removed");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/students");
});

router.post("/students/deleted/:id/restore", async (req, res) => {
  try {
    await sequelize.transaction(async (transaction) => {
      const archivedStudent = await DeletedStudent.findById(req.params.id, {
        transaction
      });
      if (!archivedStudent) throw new Error("Deleted student record not found");
      const student = await Student.findById(archivedStudent.studentId, {
        transaction
      });
      if (!student) throw new Error("Original student record not found; it cannot be restored automatically");

      await student.update({
        fullName: archivedStudent.fullName,
        gender: archivedStudent.gender,
        classId: archivedStudent.classId,
        streamId: archivedStudent.streamId,
        status: archivedStudent.previousStatus,
        isActive: archivedStudent.previousIsActive,
      }, {
        transaction
      });
      await archivedStudent.destroy({
        transaction
      });
    });
    req.flash("success", "Student restored successfully");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/students/deleted");
});

router.post("/students/:id/promote", async (req, res) => {
  try {
    const student = await Student.findById(req.params.id);
    if (!student) throw new Error("Student not found");

    const currentClass = await Class.findById(student.classId, {
      include: [{
        model: Department,
        as: "department"
      }],
    });
    if (isGraduatingClass(currentClass)) {
      await Student.update({
        isActive: false,
        status: "Graduated"
      }, {
        where: {
          id: req.params.id,
          isActive: true,
          status: "Active",
        },
      }, );
      req.flash("success", "Student marked as graduated");
      return res.redirect("/admin/students");
    }

    const targetClassId = await resolvePromotionTargetClass(
      student.classId,
      req.body.classId || null,
    );
    if (!targetClassId) throw new Error("No promotion target class found");

    await Student.update({
      classId: targetClassId,
      status: "Active",
      streamId: req.body.streamId || null,
    }, {
      where: {
        id: req.params.id,
        isActive: true,
        status: "Active"
      },
    }, );
    req.flash("success", "Student promoted successfully");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/students");
});

router.post("/students/:id/status", async (req, res) => {
  try {
    const {
      status
    } = req.body;
    if (status === "Moved") {
      await Student.update({
        status: "Moved"
      }, {
        where: {
          id: req.params.id,
          isActive: true
        }
      }, );
      req.flash("success", "Student marked as moved");
    } else {
      await Student.update({
        status: "Active"
      }, {
        where: {
          id: req.params.id
        }
      }, );
      req.flash("success", "Student status restored to active");
    }
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect(req.get("Referer") || "/admin/students");
});

// ── CSV Import & Special Routes (MUST come before /:id routes) ───────────────
router.get("/students/moved", async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = 15;
    const {
      count,
      rows
    } = await Student.findAndCountAll({
      where: {
        isActive: true,
        status: "Moved"
      },
      include: [{
          model: Class,
          as: "class"
        },
        {
          model: Stream,
          as: "stream"
        },
      ],
      order: [
        ["fullName", "ASC"]
      ],
      limit,
      offset: (page - 1) * limit,
    });

    res.render("admin/moved-students", {
      title: "Moved Students",
      students: rows.map((s) => s.toJSON()),
      pagination: {
        page,
        pages: Math.ceil(count / limit),
        total: count
      },
      admin: req.session && req.session.admin ? req.session.admin : {},
      error: req.flash("error") || [],
      success: req.flash("success") || [],
    });

  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/students");
  }
});

router.get("/students/deleted", async (req, res) => {
  try {
    const deletedStudents = await Student.findAll({
      where: {
        $or: [{
            status: "Deleted"
          },
          {
            isActive: false,
            status: "Active"
          },
        ],
      },
      include: [{
        model: Class,
        as: "class",
        include: [{
          model: Department,
          as: "department"
        }],
      }],
    });

    for (const student of deletedStudents) {
      const previousStatus = isGraduatingClass(student.class) ? "Graduated" : "Active";
      await DeletedStudent.findOrCreate({
        where: {
          studentId: student.id
        },
        defaults: {
          studentId: student.id,
          fullName: student.fullName,
          gender: student.gender,
          classId: student.classId,
          streamId: student.streamId || null,
          previousStatus,
          previousIsActive: previousStatus === "Active",
          deletedAt: student.updatedAt || new Date(),
        },
      });
      if (student.status !== "Deleted") {
        await student.update({
          status: "Deleted"
        });
      }
    }

    const archivedStudents = await DeletedStudent.findAll({
      include: [{
          model: Class,
          as: "class",
          include: [{
            model: Department,
            as: "department"
          }]
        },
        {
          model: Stream,
          as: "stream"
        },
      ],
      order: [
        ["deletedAt", "DESC"],
        ["fullName", "ASC"]
      ],
    });

    res.render("admin/deleted-students", {
      title: "Deleted Students",
      students: archivedStudents.map((student) => student.toJSON()),
      admin: req.session.admin,
      error: req.flash("error") || [],
      success: req.flash("success") || [],
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/students");
  }
});

router.get("/students/graduated", async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = 15;
    const search = String(req.query.search || "").trim();
    const selectedDeptId = String(req.query.deptId || "");
    const departments = await Department.findAll({
      order: [
        ["name", "ASC"]
      ]
    });
    const where = await graduatedStudentWhere();
    if (search) where.fullName = {
      $like: `%${search}%`
    };
    if (selectedDeptId) {
      const departmentClasses = await Class.findAll({
        where: {
          departmentId: selectedDeptId
        },
      });
      where.classId = {
        $in: departmentClasses.map((item) => item.id)
      };
    }

    const result = await Student.findAndCountAll({
      where,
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
      order: [
        ["fullName", "ASC"]
      ],
      limit,
      offset: (page - 1) * limit,
    });

    res.render("admin/graduated-students", {
      title: "Graduated Students",
      students: result.rows.map((student) => student.toJSON()),
      searchQuery: search,
      selectedDeptId,
      departments: departments.map((item) => item.toJSON()),
      pagination: {
        page,
        pages: Math.ceil(result.count / limit),
        total: result.count,
      },
      admin: req.session && req.session.admin ? req.session.admin : {},
      error: req.flash("error") || [],
      success: req.flash("success") || [],
    });

  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/dashboard");
  }
});

router.get("/students/graduated/view/:id", async (req, res) => {
  try {
    const student = await Student.findById(req.params.id, {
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
    if (!student) return res.status(404).render("404", {
      title: "Student Not Found",
      user: req.session.admin
    });
    const graduateWhere = await graduatedStudentWhere({
      id: req.params.id
    });
    if (!(await Student.count({
        where: graduateWhere
      }))) {
      return res.status(404).render("404", {
        title: "Student Not Found",
        user: req.session.admin
      });
    }
    res.render("admin/graduated-student-view", {
      title: "Graduated Student",
      student: student.toJSON(),
      admin: req.session.admin,
      error: req.flash("error") || [],
      success: req.flash("success") || [],
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/students/graduated");
  }
});

router.get("/students/graduated/print", async (req, res) => {
  try {
    const selectedDeptId = String(req.query.deptId || "");
    const where = await graduatedStudentWhere();
    if (req.query.studentId) where.id = req.query.studentId;
    if (selectedDeptId) {
      const departmentClasses = await Class.findAll({
        where: {
          departmentId: selectedDeptId
        }
      });
      where.classId = {
        $in: departmentClasses.map((item) => item.id)
      };
    }
    const students = await Student.findAll({
      where,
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
      order: [
        ["fullName", "ASC"]
      ],
    });
    res.render("admin/graduated-students-print", {
      title: "Graduated Students",
      students: students.map((item) => item.toJSON()),
      department: selectedDeptId ? await Department.findById(selectedDeptId) : null,
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/students/graduated");
  }
});

router.get("/students/import", async (req, res) => {
  let departments = [];
  try {
    departments = (await Department.findAll({
      order: [
        ["name", "ASC"]
      ]
    })).map(
      (d) => d.toJSON(),
    );
  } catch (e) {}
  let fe = [],
    fs2 = [];
  try {
    fe = req.flash("error") || [];
  } catch (e) {}
  try {
    fs2 = req.flash("success") || [];
  } catch (e) {}
  res.render("admin/students-import", {
    title: "Import Students (CSV)",
    departments,
    admin: req.session.admin,
    error: fe,
    success: fs2,
  });
});

router.post("/students/import", upload.single("csvFile"), async (req, res) => {
  try {
    if (!req.file) throw new Error("No CSV file uploaded");
    const {
      departmentId
    } = req.body;
    if (!departmentId) throw new Error("Please select a department");

    const results = await importStudentsFromCSV(req.file.path, departmentId);

    // Build summary flash message
    const msgs = [`✅ Imported ${results.inserted} student(s) successfully.`];
    if (results.skipped > 0)
      msgs.push(`⚠ Skipped ${results.skipped} duplicate(s).`);
    if (results.errors.length > 0)
      msgs.push(`❌ ${results.errors.length} error(s) — see below.`);

    req.session.importResults = results;
    req.flash("success", msgs.join(" "));
    res.redirect("/admin/students/import-results");
  } catch (err) {
    // Clean up file if multer stored it but import failed early
    if (req.file && req.file.path) {
      try {
        fs.unlinkSync(req.file.path);
      } catch (e) {}
    }
    req.flash("error", "Import failed: " + err.message);
    res.redirect("/admin/students/import");
  }
});

router.get("/students/import-results", (req, res) => {
  const results = req.session.importResults || {
    inserted: 0,
    skipped: 0,
    errors: [],
  };
  delete req.session.importResults;
  let fe = [],
    fs2 = [];
  try {
    fe = req.flash("error") || [];
  } catch (e) {}
  try {
    fs2 = req.flash("success") || [];
  } catch (e) {}
  res.render("admin/students-import-results", {
    title: "Import Results",
    results,
    admin: req.session.admin,
    error: fe,
    success: fs2,
  });
});

// ── Edit student ─────────────────────────────────────────────────────────────
router.get("/students/:id/edit", async (req, res) => {
  try {
    const student = await Student.findById(req.params.id, {
      include: [{
          model: Class,
          as: "class"
        },
        {
          model: Stream,
          as: "stream"
        },
      ],
    });
    if (!student) {
      req.flash("error", "Student not found");
      return res.redirect("/admin/students");
    }

    const departments = (
      await Department.findAll({
        order: [
          ["name", "ASC"]
        ]
      })
    ).map((d) => d.toJSON());
    const classes = (await Class.findAll({
      order: [
        ["name", "ASC"]
      ]
    })).map(
      (c) => c.toJSON(),
    );
    const streams = (await Stream.findAll({
      order: [
        ["name", "ASC"]
      ]
    })).map(
      (s) => s.toJSON(),
    );

    // build cascade maps
    const deptClassMap = {};
    classes.forEach((c) => {
      const key = String(c.departmentId);
      if (!deptClassMap[key]) deptClassMap[key] = [];
      deptClassMap[key].push({
        id: c.id,
        name: c.name
      });
    });
    const classStreamMap = {};
    streams.forEach((s) => {
      const key = String(s.classId);
      if (!classStreamMap[key]) classStreamMap[key] = [];
      classStreamMap[key].push({
        id: s.id,
        name: s.name
      });
    });

    res.render("admin/student-edit", {
      title: "Edit Student",
      student: student.toJSON(),
      departments,
      allClasses: classes,
      allStreams: streams,
      deptClassMap,
      classStreamMap,
      admin: req.session && req.session.admin ? req.session.admin : {},
      error: req.flash("error") || [],
      success: req.flash("success") || [],
    });
  } catch (err) {
    req.flash("error", err.message);
    res.redirect("/admin/students");
  }
});

// Update student
router.post("/students/:id/edit", async (req, res) => {
  try {
    const {
      fullName,
      gender,
      classId,
      streamId
    } = req.body;
    await Student.update({
      fullName,
      gender,
      classId,
      streamId: streamId || null
    }, {
      where: {
        id: req.params.id
      }
    }, );
    req.flash("success", "Student updated");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/students");
});

router.post("/classes/:id/promote", async (req, res) => {
  try {
    const currentClass = await Class.findById(req.params.id, {
      include: [{
        model: Department,
        as: "department"
      }],
    });
    if (isGraduatingClass(currentClass)) {
      const students = await Student.findAll({
        where: activeStudentWhere({
          classId: req.params.id
        }),
      });
      if (!students.length)
        throw new Error("No active students found in this class");
      await Student.update({
        isActive: false,
        status: "Graduated"
      }, {
        where: activeStudentWhere({
          classId: req.params.id
        })
      }, );
      req.flash(
        "success",
        `Marked ${students.length} student(s) as graduated`,
      );
      return res.redirect("/admin/students");
    }

    const targetClassId = await resolvePromotionTargetClass(
      req.params.id,
      req.body.classId || null,
    );
    if (!targetClassId) throw new Error("No promotion target class found");

    const students = await Student.findAll({
      where: activeStudentWhere({
        classId: req.params.id
      }),
    });
    if (!students.length)
      throw new Error("No active students found in this class");

    await promoteStudents(req.params.id, targetClassId, {
      streamId: req.body.streamId || null,
      status: "Active",
    });
    req.flash(
      "success",
      `Promoted ${students.length} student(s) to the next class`,
    );
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/students");
});

// ── Assign Teachers to Classes (GET) ──────────────────────────────────────────
router.get("/assignments/teacher-class", async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = 15;
    const selectedDeptId = req.query.deptId || "";
    const selectedClassId = req.query.classId || "";

    // Fetch all active teachers, departments, and classes for form selections
    const [teachers, departments, allClasses] = await Promise.all([
      Teacher.findAll({
        where: {
          isActive: true
        },
        include: [{
          model: Department,
          as: "department"
        }],
        order: [
          ["fullName", "ASC"]
        ],
      }),
      Department.findAll({
        order: [
          ["name", "ASC"]
        ]
      }),
      Class.findAll({
        include: [{
            model: Department,
            as: "department"
          },
          {
            model: Stream,
            as: "streams",
            order: [
              ["name", "ASC"]
            ]
          },
        ],
        order: [
          ["name", "ASC"]
        ],
      }),
    ]);

    // Build dept → classes map for front-end cascade JS
    const deptClassMap = {};
    allClasses.forEach((c) => {
      const key = String(c.departmentId);
      if (!deptClassMap[key]) deptClassMap[key] = [];
      deptClassMap[key].push({
        id: c.id,
        name: c.name,
        streams: (c.streams || []).map((s) => ({
          id: s.id,
          name: s.name
        })),
      });
    });

    const deptCodeMap = {};
    departments.forEach((dept) => {
      deptCodeMap[String(dept.id)] = dept.code || "";
    });

    // Provide filtered classes array if a department filter is selected
    const filteredClasses = selectedDeptId ?
      allClasses.filter(
        (c) => String(c.departmentId) === String(selectedDeptId),
      ) : [];

    // Build the query where clause based on filter selection
    const assignWhere = {};
    if (selectedClassId) {
      assignWhere.classId = parseInt(selectedClassId);
    } else if (selectedDeptId && filteredClasses.length) {
      assignWhere.classId = filteredClasses.map((c) => c.id);
    }

    // Fetch paginated assignments matching the filter criteria
    const {
      count,
      rows: assignments
    } = await TeacherClass.findAndCountAll({
      where: Object.keys(assignWhere).length ? assignWhere : {},
      include: [{
          model: Teacher,
          as: "teacher"
        },
        {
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
      order: [
        [{
          model: Class,
          as: "class"
        }, "name", "ASC"],
        [{
          model: Teacher,
          as: "teacher"
        }, "fullName", "ASC"],
      ],
      limit,
      offset: (page - 1) * limit,
    });

    // Handle flash safety channels
    let flashError = [],
      flashSuccess = [];
    try {
      flashError = req.flash("error") || [];
    } catch (e) {}
    try {
      flashSuccess = req.flash("success") || [];
    } catch (e) {}

    res.render("admin/assign-teacher-class", {
      title: "Assign Teachers to Classes",
      teachers,
      departments,
      filteredClasses,
      assignments,
      deptClassMap,
      deptCodeMap,
      selectedDeptId,
      selectedClassId,
      pagination: {
        page,
        pages: Math.ceil(count / limit),
        total: count
      },
      admin: req.session && req.session.admin ? req.session.admin : {},
      error: flashError,
      success: flashSuccess,
    });
  } catch (err) {
    console.error("Teacher-Class assignment view error:", err);
    req.flash("error", "Failed to load assignments: " + err.message);
    res.redirect("/admin/dashboard");
  }
});

// ── Assign Teachers to Subjects ────────────────────────────────────────────────
router.get("/assignments/teacher-subject", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const selectedDeptId = req.query.deptId || "";
  const selectedClassId = req.query.classId || "";

  const [teachers, departments, allClasses] = await Promise.all([
    Teacher.findAll({
      where: {
        isActive: true
      },
      include: [{
        model: Department,
        as: "department"
      }],
      order: [
        ["fullName", "ASC"]
      ],
    }),
    Department.findAll({
      order: [
        ["name", "ASC"]
      ]
    }),
    Class.findAll({
      include: [{
        model: Department,
        as: "department"
      }],
      order: [
        ["name", "ASC"]
      ],
    }),
  ]);

  // Classes filtered by dept for the form select
  const classes = selectedDeptId ?
    allClasses.filter((c) => c.departmentId == selectedDeptId) :
    allClasses;

  // Subjects filtered by class for the form select
  const subjects = selectedClassId ?
    await Subject.findAll({
      where: {
        classId: selectedClassId
      },
      include: [{
        model: Class,
        as: "class"
      }],
    }) :
    selectedDeptId ?
    await Subject.findAll({
      where: {
        classId: classes.map((c) => c.id)
      },
      include: [{
        model: Class,
        as: "class"
      }],
    }) :
    await Subject.findAll({
      include: [{
        model: Class,
        as: "class"
      }]
    });

  // Assignments filtered by dept/class
  const assignWhere = {};
  if (selectedClassId) assignWhere.classId = selectedClassId;
  else if (selectedDeptId && classes.length)
    assignWhere.classId = classes.map((c) => c.id);

  const {
    count,
    rows: assignments
  } = await TeacherSubject.findAndCountAll({
    where: Object.keys(assignWhere).length ? assignWhere : {},
    include: [{
        model: Teacher,
        as: "teacher"
      },
      {
        model: Subject,
        as: "subject"
      },
      {
        model: Class,
        as: "class",
        include: [{
          model: Department,
          as: "department"
        }],
      },
    ],
    order: [
      [{
        model: Class,
        as: "class"
      }, "name", "ASC"]
    ],
    limit,
    offset: (page - 1) * limit,
  });

  // dept→classes map for cascade JS
  const deptClassMap = {};
  allClasses.forEach((c) => {
    const did = c.departmentId;
    if (!deptClassMap[did]) deptClassMap[did] = [];
    deptClassMap[did].push({
      id: c.id,
      name: c.name
    });
  });

  // class→subjects map for cascade JS
  const classSubjectMap = {};
  const allSubjects = await Subject.findAll({
    include: [{
      model: Class,
      as: "class"
    }],
  });
  allSubjects.forEach((s) => {
    if (!classSubjectMap[s.classId]) classSubjectMap[s.classId] = [];
    classSubjectMap[s.classId].push({
      id: s.id,
      name: s.name
    });
  });

  let ase = [],
    ass = [];
  try {
    ase = req.flash("error") || [];
  } catch (e2) {}
  try {
    ass = req.flash("success") || [];
  } catch (e2) {}

  // ── Group assignments by teacher for the view layout ───────────────────────
  const teacherMap = {};
  assignments.forEach((a) => {
    if (!a.teacher) return;
    const tId = a.teacher.id;
    if (!teacherMap[tId]) {
      teacherMap[tId] = {
        teacherName: a.teacher.fullName,
        subjects: [],
      };
    }
    teacherMap[tId].subjects.push({
      id: a.id, // Primary key of TeacherSubject for deletion
      name: a.subject ? a.subject.name : "Unknown",
      className: a.class ? a.class.name : "Unknown",
    });
  });
  const uniqueTeacherAssignments = Object.values(teacherMap);

  res.render("admin/assign-teacher-subject", {
    title: "Assign Teachers to Subjects",
    teachers: teachers || [],
    departments: departments || [],
    classes: classes || [],
    subjects: subjects || [],
    assignments: assignments || [],
    uniqueTeacherAssignments, // Injected grouped records
    allClasses: allClasses || [],
    deptClassMap: deptClassMap || {},
    classSubjectMap: classSubjectMap || {},
    selectedDeptId: selectedDeptId || "",
    selectedClassId: selectedClassId || "",
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session && req.session.admin ? req.session.admin : {},
    error: ase,
    success: ass,
  });
});

router.post("/assignments/teacher-class", async (req, res) => {
  try {
    const {
      teacherId,
      classIds,
      classTeacherId,
      streamId
    } = req.body;
    const parsedTeacherId = parseInt(teacherId, 10);
    const parsedStreamId = streamId ? parseInt(streamId, 10) : null;
    const ids = (Array.isArray(classIds) ? classIds : [classIds].filter(Boolean))
      .map((id) => parseInt(id, 10))
      .filter((id) => Number.isInteger(id) && id > 0);

    if (!Number.isInteger(parsedTeacherId) || parsedTeacherId < 1) {
      throw new Error("Select a valid teacher.");
    }
    if (!ids.length) {
      throw new Error("Select at least one valid class.");
    }

    const teacher = await Teacher.findById(parsedTeacherId);
    if (!teacher) throw new Error("Selected teacher was not found.");
    if (parsedStreamId) {
      const stream = await Stream.findById(parsedStreamId);
      if (!stream || String(stream.classId) !== String(ids[0])) {
        throw new Error("Selected stream does not belong to the selected class.");
      }
    }

    for (const classId of ids) {
      const cls = await Class.findById(classId, {
        include: [{
          model: Department,
          as: "department"
        }],
      });
      if (!cls) throw new Error("One of the selected classes was not found.");
      const deptCode = cls && cls.department ? cls.department.code : null;

      if (
        classTeacherId === String(classId) &&
        !parsedStreamId &&
        deptCode !== "Secondary"
      ) {
        req.flash("error", "Select a stream before setting a class teacher.");
        return res.redirect("/admin/assignments/teacher-class");
      }

      const row = await TeacherClass.findOne({
        where: {
          teacherId: parsedTeacherId,
          classId,
        },
      }) || await TeacherClass.create({
        teacherId: parsedTeacherId,
        classId,
        streamId: parsedStreamId || null,
        isClassTeacher: false,
      });
      const isClassTeacher = classTeacherId === String(classId);
      await row.update({
        streamId: parsedStreamId || null
      });
      if (isClassTeacher) {
        // Only one class teacher per class/stream combination
        await TeacherClass.update({
          isClassTeacher: false
        }, {
          where: {
            classId,
            streamId: parsedStreamId || null
          },
        }, );
        await row.update({
          isClassTeacher: true
        });
      }
    }
    req.flash("success", "Teacher assigned to class(es)");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/assignments/teacher-class");
});

router.post(
  "/assignments/teacher-class/:id/set-class-teacher",
  async (req, res) => {
    try {
      const row = await TeacherClass.findById(req.params.id);
      if (row) {
        // Clear existing class teacher for that class/stream combination
        await TeacherClass.update({
          isClassTeacher: false
        }, {
          where: {
            classId: row.classId,
            streamId: row.streamId || null
          }
        }, );
        await row.update({
          isClassTeacher: true
        });
        req.flash("success", "Class teacher set");
      }
    } catch (err) {
      req.flash("error", "Error: " + err.message);
    }
    res.redirect("/admin/assignments/teacher-class");
  },
);

router.post(
  "/assignments/teacher-class/:id/unset-class-teacher",
  async (req, res) => {
    try {
      await TeacherClass.update({
        isClassTeacher: false
      }, {
        where: {
          id: req.params.id
        }
      }, );
      req.flash("success", "Class teacher role removed");
    } catch (err) {
      req.flash("error", "Error: " + err.message);
    }
    res.redirect("/admin/assignments/teacher-class");
  },
);

router.post("/assignments/teacher-class/:id/remove", async (req, res) => {
  try {
    await TeacherClass.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Assignment removed");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/assignments/teacher-class");
});

// ── Assign Subjects to Classes ─────────────────────────────────────────────────
router.get("/assignments/class-subject", async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = 15;
    const selectedDeptId = req.query.deptId || "";
    const selectedClassId = req.query.classId || "";

    let departments = [],
      allClasses = [],
      subjects = [],
      assignments = [],
      count = 0;

    // Fetch departments
    const deptRows = await Department.findAll({
      order: [
        ["name", "ASC"]
      ]
    });
    departments = deptRows.map((d) => ({
      id: d.id,
      name: d.name,
      code: d.code,
    }));

    const classRows = await Class.findAll({
      include: [{
        model: Department,
        as: "department"
      }],
      order: [
        ["name", "ASC"]
      ],
    });
    allClasses = classRows.map((c) => ({
      id: c.id,
      name: c.name,
      departmentId: c.departmentId,
      department: c.department ? {
        id: c.department.id,
        name: c.department.name,
        code: c.department.code,
      } : null,
    }));

    // Build dept→classes map for cascade JS — string keys
    const deptClassMap = {};
    allClasses.forEach((c) => {
      const key = String(c.departmentId);
      if (!deptClassMap[key]) deptClassMap[key] = [];
      deptClassMap[key].push({
        id: c.id,
        name: c.name
      });
    });

    // Subjects filtered by selected class (for the form)
    try {
      if (selectedClassId) {
        subjects = await Subject.findAll({
          where: {
            classId: selectedClassId
          },
          include: [{
            model: Class,
            as: "class"
          }],
        });
      } else if (selectedDeptId) {
        const deptClasses = allClasses
          .filter((c) => c.departmentId == selectedDeptId)
          .map((c) => c.id);
        subjects = deptClasses.length ?
          await Subject.findAll({
            where: {
              classId: deptClasses
            },
            include: [{
              model: Class,
              as: "class"
            }],
          }) : [];
      } else {
        subjects = await Subject.findAll({
          include: [{
            model: Class,
            as: "class"
          }],
        });
      }
    } catch (e) {
      console.error("class-subject subjects error:", e.message);
    }

    // Build class→subjects map for cascade JS — string keys
    const classSubjectMap = {};
    const allSubjectsForMap = await Subject.findAll();
    allSubjectsForMap.forEach((s) => {
      const key = String(s.classId);
      if (!classSubjectMap[key]) classSubjectMap[key] = [];
      classSubjectMap[key].push({
        id: s.id,
        name: s.name
      });
    });

    // Assignments filtered by dept/class
    const assignWhere = {};
    if (selectedClassId) {
      assignWhere.classId = parseInt(selectedClassId);
    } else if (selectedDeptId && allClasses.length) {
      const deptClasses = allClasses
        .filter((c) => String(c.departmentId) === String(selectedDeptId))
        .map((c) => c.id);
      if (deptClasses.length) assignWhere.classId = deptClasses;
    }

    try {
      const result = await ClassSubject.findAndCountAll({
        where: Object.keys(assignWhere).length ? assignWhere : {},
        include: [{
            model: Class,
            as: "class",
            include: [{
              model: Department,
              as: "department"
            }],
          },
          {
            model: Subject,
            as: "subject"
          },
        ],
        order: [
          [{
            model: Class,
            as: "class"
          }, "name", "ASC"]
        ],
        limit,
        offset: (page - 1) * limit,
      });
      // Convert to plain JSON so Pug can access nested associations
      assignments = result.rows.map((r) => r.toJSON());
      count = result.count;
    } catch (e) {
      console.error("class-subject assignments error:", e.message);
    }

    const filteredClasses = selectedDeptId ?
      allClasses.filter(
        (c) => String(c.departmentId) === String(selectedDeptId),
      ) :
      allClasses;

    let fe = [],
      fs2 = [];
    try {
      fe = req.flash("error") || [];
    } catch (e) {}
    try {
      fs2 = req.flash("success") || [];
    } catch (e) {}

    res.render("admin/assign-class-subject", {
      title: "Assign Subjects to Classes",
      departments: departments || [],
      allClasses: allClasses || [],
      filteredClasses: filteredClasses || [],
      subjects: subjects || [],
      assignments: assignments || [],
      deptClassMap: deptClassMap || {},
      classSubjectMap: classSubjectMap || {},
      selectedDeptId: selectedDeptId || "",
      selectedClassId: selectedClassId || "",
      pagination: {
        page,
        pages: Math.ceil(count / limit),
        total: count
      },
      admin: req.session && req.session.admin ? req.session.admin : {},
      error: fe,
      success: fs2,
    });
  } catch (err) {
    console.error("assign-class-subject error:", err);
    res.render("admin/assign-class-subject", {
      title: "Assign Subjects to Classes",
      departments: [],
      allClasses: [],
      filteredClasses: [],
      subjects: [],
      assignments: [],
      deptClassMap: {},
      classSubjectMap: {},
      selectedDeptId: "",
      selectedClassId: "",
      pagination: {
        page: 1,
        pages: 0,
        total: 0
      },
      admin: req.session && req.session.admin ? req.session.admin : {},
      error: ["Error loading page: " + err.message],
      success: [],
    });
  }
});

router.post("/assignments/class-subject", async (req, res) => {
  try {
    const {
      classId,
      subjectIds
    } = req.body;
    const ids = Array.isArray(subjectIds) ? subjectIds : [subjectIds];
    for (const subjectId of ids) {
      await ClassSubject.findOrCreate({
        where: {
          classId,
          subjectId
        }
      });
    }
    req.flash("success", "Subject(s) assigned to class");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/assignments/class-subject");
});

router.post("/assignments/class-subject/:id/remove", async (req, res) => {
  try {
    await ClassSubject.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Assignment removed");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/assignments/class-subject");
});

// ── Assign Teachers to Subjects ────────────────────────────────────────────────
router.get("/assignments/teacher-subject", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const selectedDeptId = req.query.deptId || "";
  const selectedClassId = req.query.classId || "";

  const [teachers, departments, allClasses] = await Promise.all([
    Teacher.findAll({
      where: {
        isActive: true
      },
      include: [{
        model: Department,
        as: "department"
      }],
      order: [
        ["fullName", "ASC"]
      ],
    }),
    Department.findAll({
      order: [
        ["name", "ASC"]
      ]
    }),
    Class.findAll({
      include: [{
        model: Department,
        as: "department"
      }],
      order: [
        ["name", "ASC"]
      ],
    }),
  ]);

  // Classes filtered by dept for the form select
  const classes = selectedDeptId ?
    allClasses.filter((c) => c.departmentId == selectedDeptId) :
    allClasses;

  // Subjects filtered by class for the form select
  const subjects = selectedClassId ?
    await Subject.findAll({
      where: {
        classId: selectedClassId
      },
      include: [{
        model: Class,
        as: "class"
      }],
    }) :
    selectedDeptId ?
    await Subject.findAll({
      where: {
        classId: classes.map((c) => c.id)
      },
      include: [{
        model: Class,
        as: "class"
      }],
    }) :
    await Subject.findAll({
      include: [{
        model: Class,
        as: "class"
      }]
    });

  // Assignments filtered by dept/class
  const assignWhere = {};
  if (selectedClassId) assignWhere.classId = selectedClassId;
  else if (selectedDeptId && classes.length)
    assignWhere.classId = classes.map((c) => c.id);

  const {
    count,
    rows: assignments
  } = await TeacherSubject.findAndCountAll({
    where: Object.keys(assignWhere).length ? assignWhere : {},
    include: [{
        model: Teacher,
        as: "teacher"
      },
      {
        model: Subject,
        as: "subject"
      },
      {
        model: Class,
        as: "class",
        include: [{
          model: Department,
          as: "department"
        }],
      },
    ],
    order: [
      [{
        model: Class,
        as: "class"
      }, "name", "ASC"]
    ],
    limit,
    offset: (page - 1) * limit,
  });

  // dept→classes map for cascade JS
  const deptClassMap = {};
  allClasses.forEach((c) => {
    const did = c.departmentId;
    if (!deptClassMap[did]) deptClassMap[did] = [];
    deptClassMap[did].push({
      id: c.id,
      name: c.name
    });
  });

  // class→subjects map for cascade JS
  const classSubjectMap = {};
  const allSubjects = await Subject.findAll({
    include: [{
      model: Class,
      as: "class"
    }],
  });
  allSubjects.forEach((s) => {
    if (!classSubjectMap[s.classId]) classSubjectMap[s.classId] = [];
    classSubjectMap[s.classId].push({
      id: s.id,
      name: s.name
    });
  });

  let ase = [],
    ass = [];
  try {
    ase = req.flash("error") || [];
  } catch (e2) {}
  try {
    ass = req.flash("success") || [];
  } catch (e2) {}
  res.render("admin/assign-teacher-subject", {
    title: "Assign Teachers to Subjects",
    teachers: teachers || [],
    departments: departments || [],
    classes: classes || [],
    subjects: subjects || [],
    assignments: assignments || [],
    allClasses: allClasses || [],
    deptClassMap: deptClassMap || {},
    classSubjectMap: classSubjectMap || {},
    selectedDeptId: selectedDeptId || "",
    selectedClassId: selectedClassId || "",
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session && req.session.admin ? req.session.admin : {},
    error: ase,
    success: ass,
  });
});

router.post("/assignments/teacher-subject", async (req, res) => {
  try {
    const {
      teacherId,
      classId,
      subjectIds
    } = req.body;
    const ids = Array.isArray(subjectIds) ? subjectIds : [subjectIds];
    for (const subjectId of ids) {
      await TeacherSubject.findOrCreate({
        where: {
          teacherId,
          subjectId,
          classId
        },
      });
    }
    req.flash("success", "Teacher assigned to subject(s)");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/assignments/teacher-subject");
});

router.post("/assignments/teacher-subject/:id/remove", async (req, res) => {
  try {
    await TeacherSubject.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Assignment removed");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/assignments/teacher-subject");
});

// ── Holidays ───────────────────────────────────────────────────────────────────
router.get("/holidays", async (req, res) => {
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  const {
    count,
    rows: holidays
  } = await PublicHoliday.findAndCountAll({
    order: [
      ["date", "ASC"]
    ],
    limit,
    offset: (page - 1) * limit,
  });
  res.render("admin/holidays", {
    title: "Public Holidays",
    holidays,
    pagination: {
      page,
      pages: Math.ceil(count / limit),
      total: count
    },
    admin: req.session.admin,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

router.post("/holidays", async (req, res) => {
  try {
    await PublicHoliday.create(req.body);
    req.flash("success", "Holiday added");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/holidays");
});

router.post("/holidays/:id/delete", async (req, res) => {
  try {
    await PublicHoliday.destroy({
      where: {
        id: req.params.id
      }
    });
    req.flash("success", "Holiday removed");
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/holidays");
});

// ── Attendance Report ──────────────────────────────────────────────────────────
router.get("/reports/attendance", async (req, res) => {
  try {
    const {
      classId,
      streamId,
      fromDate,
      toDate,
      status = "Active"
    } = req.query;
    const page = parseInt(req.query.page) || 1;
    const limit = 15;

    // 1. Fetch all classes for the main dropdown
    const classes = await Class.findAll({
      include: [{
        model: Department,
        as: "department"
      }],
      order: [
        ["name", "ASC"]
      ],
    });

    // 2. Build map for cascading stream dropdown
    const classStreamMap = {};
    for (const cls of classes) {
      const streams = await Stream.findAll({
        where: {
          classId: cls.id
        }
      });
      classStreamMap[cls.id] = streams.map((s) => ({
        id: s.id,
        name: s.name
      }));
    }

    let report = null;
    let className = "";
    let total = 0;
    let summary = [];
    let reportPeriod = null;

    // 3. Process report if a class was selected
    if (classId) {
      const cls = await Class.findById(classId, {
        include: [{
          model: Department,
          as: "department"
        }],
      });
      className = cls ? cls.name : "Unknown Class";

      const termRange = await getOpenTermDateRange(fromDate, toDate);
      if (!termRange) throw new Error("No open term is configured for the current academic year.");
      if (!termRange.valid) throw new Error("The selected dates are outside the open term.");
      const reportFromDate = termRange.startDate;
      const reportToDate = termRange.endDate;
      const schoolDays = await countSchoolDays(reportFromDate, reportToDate);
      reportPeriod = {
        fromDate: reportFromDate,
        toDate: reportToDate,
        term: termRange.term.name,
        schoolDays,
      };

      // 4. Construct Date Filter constraints from the open term range
      let dateFilter = {};
      dateFilter.date = {
        $between: [reportFromDate, reportToDate]
      };

      // 5. Fetch students with pagination and stream filter
      const studentWhere = await studentStatusWhere(status, classId);
      if (streamId) studentWhere.streamId = streamId;

      const {
        count,
        rows: students
      } = await Student.findAndCountAll({
        where: studentWhere,
        include: [{
          model: Stream,
          as: "stream"
        }],
        order: [
          ["fullName", "ASC"]
        ],
        limit,
        offset: (page - 1) * limit,
      });

      total = count;

      // 6. If students exist, fetch attendance and calculate summary
      if (students.length > 0) {
        const attendance = await Attendance.findAll({
          where: {
            studentId: {
              $in: students.map((s) => s.id)
            },
            ...dateFilter, // Inject from/to dates
          },
        });

        summary = students.map((s) => {
          const records = attendance.filter((a) => a.studentId === s.id);
          return {
            student: s,
            present: records.filter((r) => r.status === "present").length,
            absent: records.filter((r) => r.status === "absent").length,
            sick: records.filter((r) => r.status === "sick").length,
            total: records.length,
            schoolDays: schoolDays,
          };
        });
        report = {
          summary: summary
        };
      }
    }

    // 7. Render view and pass all state variables
    res.render("admin/report-attendance", {
      title: "Attendance Report",
      classes,
      classStreamMap,
      selectedClass: classId,
      selectedStream: streamId,
      selectedStatus: status,
      fromDate,
      toDate,
      reportPeriod,
      className,
      report,
      summary,
      pagination: total > 0 ? {
        page,
        pages: Math.ceil(total / limit),
        total
      } : null,
      admin: req.session.admin,
      error: flash(req, "error"),
      success: flash(req, "success"),
    });
  } catch (err) {
    console.error("Attendance Report Error:", err);
    req.flash("error", "Error generating report: " + err.message);
    res.redirect("/admin/dashboard");
  }
});

// ── Print Attendance (full class, no pagination) ───────────────────────────────
router.get("/reports/attendance/print", async (req, res) => {
  try {
    const {
      classId,
      streamId,
      fromDate,
      toDate,
      status = "Active"
    } = req.query;

    // A class is required to generate a print report
    if (!classId) {
      req.flash("error", "Please select a class to print the report.");
      return res.redirect("/admin/reports/attendance");
    }

    // 1. Fetch class info for the print header
    const cls = await Class.findById(classId, {
      include: [{
        model: Department,
        as: "department"
      }],
    });
    if (!cls) {
      req.flash("error", "Class not found.");
      return res.redirect("/admin/reports/attendance");
    }

    const termRange = await getOpenTermDateRange(fromDate, toDate);
    if (!termRange) throw new Error("No open term is configured for the current academic year.");
    if (!termRange.valid) throw new Error("The selected dates are outside the open term.");
    const reportFromDate = termRange.startDate;
    const reportToDate = termRange.endDate;
    const schoolDays = await countSchoolDays(reportFromDate, reportToDate);

    // 2. Construct Date Filter constraints from the open term range
    let dateFilter = {};
    dateFilter.date = {
      $between: [reportFromDate, reportToDate]
    };

    // 3. Build student query (Filter by class and optional stream)
    const studentWhere = await studentStatusWhere(status, classId);
    if (streamId) studentWhere.streamId = streamId;

    // 4. Fetch ALL matching students (Notice: no limit or offset for printing)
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

    let summary = [];

    // 5. Fetch attendance and calculate summary if students exist
    if (students.length > 0) {
      const attendance = await Attendance.findAll({
        where: {
          studentId: {
            $in: students.map((s) => s.id)
          },
          ...dateFilter, // Inject from/to dates
        },
      });

      summary = students.map((s) => {
        const records = attendance.filter((a) => a.studentId === s.id);
        return {
          student: s,
          present: records.filter((r) => r.status === "present").length,
          absent: records.filter((r) => r.status === "absent").length,
          sick: records.filter((r) => r.status === "sick").length,
          total: records.length,
          schoolDays: schoolDays,
        };
      });
    }

    // 6. Render the print-specific view
    res.render("admin/print-attendance", {
      title: "Print Attendance Report",
      cls,
      summary,
      fromDate: reportFromDate,
      toDate: reportToDate,
      reportPeriod: {
        term: termRange.term.name,
        schoolDays,
      },
    });
  } catch (err) {
    console.error("Print Attendance Report Error:", err);
    req.flash("error", "Error generating print report: " + err.message);
    res.redirect("/admin/reports/attendance");
  }
});

// ── Examination Report ────────────────────────────────────────────────────────
router.get("/reports/examination", async (req, res) => {
  const classes = await Class.findAll({
    where: reportDepartmentId(req) ? {
      departmentId: reportDepartmentId(req)
    } : {},
    include: [{
      model: Department,
      as: "department"
    }],
  });
  const currentYear = await getCurrentYear();
  const page = parseInt(req.query.page) || 1;
  const limit = 15;
  let report = null,
    total = 0;

  if (req.query.classId) {
    if (!await reportClassIsAllowed(req, req.query.classId)) {
      return res.status(403).send("You may only view examination reports for your department.");
    }
    const where = {
      classId: req.query.classId
    };
    if (req.query.term) where.term = req.query.term;
    if (req.query.year) where.academicYear = req.query.year;
    const {
      count,
      rows: marks
    } = await Mark.findAndCountAll({
      where,
      include: [{
          model: Student,
          as: "student",
          where: await studentStatusWhere(req.query.status || "Active", req.query.classId),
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
        },
        {
          model: Subject,
          as: "subject"
        },
      ],
      order: [
        [{
          model: Student,
          as: "student",
        }, "fullName", "ASC"]
      ],
      limit,
      offset: (page - 1) * limit,
    });
    report = marks;
    total = count;
  }

  const allTerms = currentYear && currentYear.terms ? currentYear.terms : [];
  res.render("admin/report-examination", {
    title: "Examination Report",
    classes,
    report,
    currentYear,
    allTerms,
    selectedClass: req.query.classId,
    selectedTerm: req.query.term || "",
    selectedYear: req.query.year || "",
    selectedStatus: req.query.status || "Active",
    pagination: {
      page,
      pages: Math.ceil(total / limit),
      total
    },
    admin: req.session.admin,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

// ── Helper: build class student reports ───────────────────────────────────────
async function buildClassReports(req, classId, term, year, status = "Active") {
  if (!await reportClassIsAllowed(req, classId)) {
    throw new Error("You may only view reports for your department.");
  }
  const cls = await Class.findById(classId, {
    include: [{
      model: Department,
      as: "department"
    }],
  });
  const students = await Student.findAll({
    where: await studentStatusWhere(status, classId),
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
    order: [
      ["fullName", "ASC"]
    ],
  });
  const deptCode = cls && cls.department ? cls.department.code : "";
  const isPrimary = isPrimaryClass(cls ? cls.name : "", deptCode);
  const studentReports = await Promise.all(
    students.map(async (student) => {
      const allMarks = await Mark.findAll({
        where: {
          studentId: student.id,
          term,
          academicYear: year
        },
        include: [{
          model: Subject,
          as: "subject"
        }],
      });
      const marks = await filterMarksForStudent(student, allMarks);
      const formattedMarks = marks.map((m) => {
        const raw = m.toJSON ? m.toJSON() : m;
        const sName = raw.subject ? raw.subject.name : "";
        const cName = cls ? cls.name : "";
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
      const attendance = await Attendance.findAll({
        where: {
          studentId: student.id
        },
      });
      const presentDays = attendance.filter(
        (a) => a.status === "present",
      ).length;
      const totalDays = attendance.length;
      const reportComments = await ReportComment.findAll({
        where: {
          studentId: student.id,
          term,
          academicYear: year
        },
      });
      const reportComment =
        reportComments.find((c) => c.classId === classId) ||
        reportComments.sort(
          (a, b) => new Date(b.createdAt) - new Date(a.createdAt),
        )[0] ||
        null;
      return {
        student: student.toJSON(),
        marks: formattedMarks,
        presentDays,
        totalDays,
        reportComment: reportComment ? reportComment.toJSON() : null,
      };
    }),
  );
  return {
    cls: cls ? cls.toJSON() : {},
    deptCode,
    isPrimary,
    studentReports
  };
}

// ── Print All Progressive Reports (CA) for a Class ────────────────────────────
router.get("/reports/print-all-report-cards", async (req, res) => {
  try {
    const {
      classId,
      term,
      year,
      status
    } = req.query;
    if (!classId) {
      return res
        .status(400)
        .send(
          '<h2>Missing classId parameter</h2><a href="/admin/reports/examination">Go back</a>',
        );
    }
    const t = term || "Term 1",
      y = year || "2024/2025",
      s = status || "Active";
    const {
      cls,
      studentReports
    } = await buildClassReports(req, classId, t, y, s);
    const deptCode = cls.department ? cls.department.code : "";
    studentReports.forEach((studentReport) => {
      studentReport.marks.forEach((mark) => {
        if (isArtDesignJunior(
            mark.subject ? mark.subject.name : "",
            cls.name,
            deptCode,
          )) {
          mark.totalScore = calculateArtJuniorScore(mark).sum;
          mark.grade = getGrade(mark.totalScore);
        }
      });
    });
    res.render("admin/print-all-progressive", {
      title: "Progressive Report Cards — " + (cls.name || ""),
      cls,
      studentReports,
      term: t,
      year: y,
      status: s,
      getRemark,
      isArtDesignJunior,
      isArtDesignSubject,
      isArtDesignPrimary,
      ART_MAX,
      artGrade,
      admin: req.session && req.session.admin ? req.session.admin : {},
    });
  } catch (err) {
    console.error("print-all-progressive error:", err);
    res
      .status(500)
      .send(
        "<h2>Error: " +
        err.message +
        '</h2><a href="/admin/reports/examination">Go back</a>',
      );
  }
});

// ── Print All Final Reports (FE) for a Class ──────────────────────────────────
router.get("/reports/print-all-final-reports", async (req, res) => {
  try {
    const {
      classId,
      term,
      year,
      status
    } = req.query;
    if (!classId) {
      return res
        .status(400)
        .send(
          '<h2>Missing classId parameter</h2><a href="/admin/reports/examination">Go back</a>',
        );
    }
    const t = term || "Term 1",
      y = year || "2024/2025",
      s = status || "Active";
    const {
      cls,
      deptCode,
      isPrimary,
      studentReports
    } =
    await buildClassReports(req, classId, t, y, s);
    if (isStage12PrimaryFinalReportClass(cls.name, deptCode)) {
      studentReports.forEach((studentReport) => {
        studentReport.marks = studentReport.marks.filter((mark) =>
          isStage12PrimaryFinalReportSubject(
            mark.subject ? mark.subject.name : "",
            cls.name,
            deptCode,
          ),
        );
      });
    }
    // Collect all unique subjects across all student marks
    const subjectMap = {};
    studentReports.forEach((sr) =>
      sr.marks.forEach((m) => {
        if (m.subject && !subjectMap[m.subjectId])
          subjectMap[m.subjectId] = m.subject;
      }),
    );
    const subjects = Object.values(subjectMap);
    res.render("admin/print-all-final", {
      title: "Final Report Cards — " + (cls.name || ""),
      cls,
      deptCode,
      isPrimary,
      isArtDesignPrimary,
      getSecondaryJuniorRemark,
      getSecondarySeniorRemark,
      studentReports,
      subjects,
      term: t,
      year: y,
      admin: req.session && req.session.admin ? req.session.admin : {},
    });
  } catch (err) {
    console.error("print-all-final error:", err);
    res
      .status(500)
      .send(
        "<h2>Error: " +
        err.message +
        '</h2><a href="/admin/reports/examination">Go back</a>',
      );
  }
});

// ── Exam Analysis (Admin) ─────────────────────────────────────────────────────
router.get("/reports/exam-analysis", async (req, res) => {
  const currentYear = await getCurrentYear();
  const classes = await Class.findAll({
    where: reportDepartmentId(req) ? {
      departmentId: reportDepartmentId(req)
    } : {},
    include: [{
      model: Department,
      as: "department"
    }],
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

  let analysisData = null;
  if (req.query.classId) {
    if (!await reportClassIsAllowed(req, req.query.classId)) {
      return res.status(403).send("You may only view exam analysis for your department.");
    }
    const cls = await Class.findById(req.query.classId, {
      include: [{
        model: Department,
        as: "department"
      }],
    });
    const deptCode = cls && cls.department ? cls.department.code : "";
    const marks = await Mark.findAll({
      where: {
        classId: req.query.classId,
        term,
        academicYear: year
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
    const totalStudents = await Student.count({
      where: studentWhereForClass(cls, {
        classId: req.query.classId
      }),
    });
    analysisData = {
      cls: cls ? cls.toJSON() : null,
      deptCode,
      totalStudents,
      subjects: buildExamAnalysis(
        marks.map((m) => m.toJSON()),
        deptCode,
      ),
    };
  }

  res.render("admin/exam-analysis", {
    title: "Exam Analysis",
    classes,
    analysisData,
    term,
    year,
    currentYear,
    academicYears,
    admin: req.session.admin,
    error: req.flash("error"),
    success: req.flash("success"),
  });
});

// ── Admin Academic Report (print) ─────────────────────────────────────────────
router.get("/reports/academic-report/:classId", async (req, res) => {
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
    if (!cls || !await reportClassIsAllowed(req, req.params.classId)) {
      return res.status(403).send("You may only view academic reports for your department.");
    }
    const deptCode = cls && cls.department ? cls.department.code : "";
    const isPrimary = deptCode === "Primary" || deptCode === "EYC";
    const students = await Student.findAll({
      where: activeStudentWhere({
        classId: req.params.classId
      }),
      include: [{
        model: Stream,
        as: "stream"
      }],
      order: [
        ["fullName", "ASC"]
      ],
    });
    const marks = await Mark.findAll({
      where: {
        classId: req.params.classId,
        term,
        academicYear: year
      },
      include: [{
        model: Subject,
        as: "subject"
      }],
    });
    const marksByStudent = {};
    marks.forEach((m) => {
      if (!marksByStudent[m.studentId]) marksByStudent[m.studentId] = [];
      marksByStudent[m.studentId].push(m.toJSON());
    });
    const studentReports = students.map((s) => ({
      student: s.toJSON(),
      marks: marksByStudent[s.id] || [],
    }));
    const subjectMap = {};
    marks.forEach((m) => {
      if (m.subject && !subjectMap[m.subjectId])
        subjectMap[m.subjectId] = m.subject.toJSON();
    });
    const subjects = Object.values(subjectMap);
    res.render("admin/academic-report", {
      title: "Academic Report",
      cls: cls ? cls.toJSON() : {},
      deptCode,
      isPrimary,
      subjects,
      studentReports,
      term,
      year,
      getPrimaryExamGrade,
      primaryExamPassed,
      secondaryExamPassed,
      admin: req.session.admin,
    });
  } catch (err) {
    console.error("academic-report error:", err);
    res
      .status(500)
      .send(
        "<h2>Error: " +
        err.message +
        '</h2><a href="/admin/reports/exam-analysis">Go back</a>',
      );
  }
});

// ── Admin Reset Teacher Password ─────────────────────────────────────────────
router.post("/teachers/:id/reset-password", async (req, res) => {
  try {
    const teacher = await Teacher.findById(req.params.id);
    if (!teacher) throw new Error("Teacher not found");

    // Generate HMAC-bound token (30 min expiry, single use)
    const raw = crypto.randomBytes(32).toString("hex");
    const bound = require("crypto")
      .createHmac("sha256", teacher.email.toLowerCase())
      .update(raw)
      .digest("hex");
    const expiry = new Date(Date.now() + 30 * 60 * 1000); // 30 minutes
    await teacher.update({
      resetToken: bound,
      resetTokenExpiry: expiry,
      mustChangePassword: true,
    });
    const resetUrl = `${process.env.APP_URL || "https://rams.dodomacams.org"}/auth/teacher/reset-password/${raw}?email=${encodeURIComponent(teacher.email)}`;
    if (process.env.SM_US && process.env.SM_PA) {
      await sendPasswordResetEmail(teacher, raw);
      req.flash(
        "success",
        `Password reset link sent to ${teacher.email} (expires in 30 minutes)`,
      );
    } else {
      req.flash(
        "success",
        `Email is not configured. Share this one-time reset link with ${teacher.fullName} (expires in 30 minutes): ${resetUrl}`,
      );
    }
  } catch (err) {
    req.flash("error", "Error: " + err.message);
  }
  res.redirect("/admin/teachers");
});

// ── CSV Template Download ────────────────────────────────────────────────────
router.get("/students/import-template", (req, res) => {
  const csv = [
    "fullName,gender,class,stream",
    "Jane Doe,Female,Grade 1,A",
    "John Smith,Male,Grade 2,B",
    "Mary Johnson,Female,Grade 1,",
  ].join(String.fromCharCode(10)) + String.fromCharCode(10);
  res.setHeader("Content-Type", "text/csv");
  res.setHeader(
    "Content-Disposition",
    'attachment; filename="students-import-template.csv"',
  );
  res.send(csv);
});

// ── Backup Management ────────────────────────────────────────────────────────
router.get("/backup", async (req, res) => {
  const backupDir = path.resolve(process.env.BACKUP_DIR || "./backups");
  let backupFiles = [];
  try {
    if (fs.existsSync(backupDir)) {
      backupFiles = fs
        .readdirSync(backupDir)
        .filter((f) => f.endsWith(".zip") || f.endsWith(".sql.gz"))
        .map((f) => {
          const stat = fs.statSync(path.join(backupDir, f));
          return {
            name: f,
            size: (stat.size / 1024).toFixed(1) + " KB",
            date: stat.mtime.toLocaleString(),
          };
        })
        .sort((a, b) => new Date(b.date) - new Date(a.date));
    }
  } catch (e) {}

  let fe = [],
    fs2 = [];
  try {
    fe = req.flash("error") || [];
  } catch (e) {}
  try {
    fs2 = req.flash("success") || [];
  } catch (e) {}

  res.render("admin/backup", {
    title: "Database Backup",
    backupFiles,
    backupEmail: process.env.BACKUP_EMAIL || process.env.SM_US || "Not configured",
    admin: req.session.admin,
    error: fe,
    success: fs2,
  });
});

router.get("/backup/download/:filename", (req, res) => {
  const filename = req.params.filename;
  if (
    path.basename(filename) !== filename ||
    !/^backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?\.(?:zip|sql\.gz)$/.test(filename)
  ) {
    return res.status(404).send("Backup not found");
  }

  const backupPath = path.join(
    path.resolve(process.env.BACKUP_DIR || "./backups"),
    filename,
  );
  if (!fs.existsSync(backupPath)) return res.status(404).send("Backup not found");
  return res.download(backupPath, filename);
});

router.post("/backup/run", async (req, res) => {
  try {
    const result = await runBackup(true);
    if (result.success) {
      req.flash(
        "success",
        result.warning ?
        `Backup created locally: ${result.file}. ${result.warning}` :
        result.emailSent ?
        `Backup created and emailed: ${result.file}` :
        `Backup created locally: ${result.file}`,
      );
    } else {
      req.flash("error", "Backup failed: " + result.error);
    }
  } catch (err) {
    req.flash("error", "Backup error: " + err.message);
  }
  res.redirect("/admin/backup");
});

router.get("/report-access-requests", async (req, res) => {
  const isAdministrator = Boolean(req.session.admin);
  const reviewer = req.session.teacher;
  if (!isAdministrator && (!reviewer || reviewer.role !== "head_of_department")) {
    return res.status(403).render("permission-denied", {
      title: "Access Restricted",
      message: "Only administrators and Heads of Department can review report access requests.",
      returnUrl: "/",
      user: reviewer || req.session.admin,
    });
  }
  if (!isAdministrator && !reviewer.departmentId) {
    return res.status(403).render("permission-denied", {
      title: "Access Restricted",
      message: "Your account must be assigned to a department to review report access requests.",
      returnUrl: "/teacher/reports/exam-analysis",
      user: reviewer,
    });
  }
  try {
    const where = {
      status: "pending"
    };
    if (!isAdministrator) where.departmentId = reviewer.departmentId;
    const requests = await ReportAccessRequest.findAll({
      where,
      include: [{
          model: Teacher,
          as: "requester"
        },
        {
          model: Student,
          as: "student",
          include: [{
            model: Class,
            as: "class"
          }]
        },
        {
          model: Department,
          as: "department"
        },
      ],
      order: [
        ["createdAt", "ASC"]
      ],
      limit: 250,
    });
    res.render("admin/report-access-requests", {
      title: "Report Access Requests",
      requests,
      admin: req.session.admin,
      teacher: reviewer,
      error: req.flash("error"),
      success: req.flash("success"),
    });
  } catch (err) {
    console.error("Report access request inbox error:", err);
    req.flash("error", "Unable to load report access requests.");
    res.redirect(isAdministrator ? "/admin/dashboard" : "/teacher/reports/exam-analysis");
  }
});

router.post("/report-access-requests/review/:id", async (req, res) => {
  const isAdministrator = Boolean(req.session.admin);
  const reviewer = req.session.teacher;
  if (!isAdministrator && (!reviewer || reviewer.role !== "head_of_department")) {
    return res.status(403).render("permission-denied", {
      title: "Access Restricted",
      message: "Only administrators and Heads of Department can review report access requests.",
      returnUrl: "/",
      user: reviewer || req.session.admin,
    });
  }
  if (!isAdministrator && !reviewer.departmentId) {
    return res.status(403).render("permission-denied", {
      title: "Access Restricted",
      message: "Your account must be assigned to a department to review report access requests.",
      returnUrl: "/teacher/reports/exam-analysis",
      user: reviewer,
    });
  }
  try {
    const decision = req.body.decision;
    if (!["approved", "rejected"].includes(decision)) {
      throw new Error("Choose approve or reject.");
    }
    const request = await ReportAccessRequest.findById(req.params.id, {
      include: [{
        model: Student,
        as: "student",
        include: [{
          model: Class,
          as: "class"
        }]
      }],
    });
    if (!request || request.status !== "pending") {
      throw new Error("This request is no longer pending.");
    }
    if (!isAdministrator && (
        String(request.departmentId) !== String(reviewer.departmentId) ||
        !request.student ||
        !request.student.class ||
        String(request.student.class.departmentId) !== String(reviewer.departmentId)
      )) {
      return res.status(403).render("permission-denied", {
        title: "Access Restricted",
        message: "You can only review requests for students in your assigned department.",
        returnUrl: "/teacher/report-access-requests",
        user: reviewer,
      });
    }
    await request.update({
      status: decision,
      expiresAt: decision === "approved" ?
        new Date(Date.now() + 24 * 60 * 60 * 1000) : null,
      reviewedByType: isAdministrator ? "admin" : "teacher",
      reviewedById: isAdministrator ? req.session.admin.id : reviewer.id,
      reviewerName: isAdministrator ? req.session.admin.username : reviewer.fullName,
      reviewNote: typeof req.body.reviewNote === "string" ?
        req.body.reviewNote.trim().slice(0, 500) || null : null,
    });
    req.flash("success", `Report access request ${decision}.`);
  } catch (err) {
    req.flash("error", err.message);
  }
  res.redirect("/admin/report-access-requests");
});

router.get("/activity-logs", async (req, res) => {
  if (!req.session.admin) {
    return res.status(403).render("permission-denied", {
      title: "Access Restricted",
      message: "Only an administrator can view activity logs.",
      returnUrl: req.session.teacher ? "/teacher/dashboard" : "/",
      user: req.session.teacher || null,
    });
  }
  const requestedPage = Number.parseInt(req.query.page, 10);
  const requestedPageNumber = Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  const limit = 20;
  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  try {
    await ActivityLog.destroy({
      where: {
        createdAt: {
          $lt: cutoff
        }
      },
    });
    const where = {
      createdAt: {
        $gte: cutoff
      },
    };
    const count = await ActivityLog.count({
      where
    });
    const totalPages = Math.max(1, Math.ceil(count / limit));
    const page = Math.min(requestedPageNumber, totalPages);
    const logs = await ActivityLog.findAll({
      where,
      attributes: {
        include: [
          [
            sequelize.fn("DATE_FORMAT", sequelize.col("createdAt"), "%Y-%m-%d %H:%i:%s"),
            "databaseDateTime",
          ]
        ],
      },
      order: [
        ["createdAt", "DESC"]
      ],
      limit,
      offset: (page - 1) * limit,
    });
    const pageNumbers = [];
    const firstPageNumber = Math.max(1, page - 2);
    const lastPageNumber = Math.min(totalPages, page + 2);
    for (let pageNumber = firstPageNumber; pageNumber <= lastPageNumber; pageNumber += 1) {
      pageNumbers.push(pageNumber);
    }
    res.render("admin/activity-logs", {
      title: "Activity Logs",
      logs: logs.map((entry) => {
        const row = entry.toJSON();
        const role = row.actorRole || "teacher";
        const actorLabel = row.actorType === "admin" ?
          "Admin" :
          role.split("_").map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
        return {
          ...row,
          actorLabel
        };
      }),
      page,
      totalPages,
      pageNumbers,
      totalCount: count,
      admin: req.session.admin,
      error: req.flash("error"),
      success: req.flash("success"),
    });
  } catch (err) {
    console.error("Activity log page error:", err);
    req.flash("error", "Unable to load activity logs.");
    res.redirect("/admin/dashboard");
  }
});

module.exports = router;
