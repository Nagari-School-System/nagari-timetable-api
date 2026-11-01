import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { z } from "zod";
import { Prisma } from "../generated/prisma/client";
import { prisma } from "./db";
import schoolsRouter from "./routes/schools";
import timetablesRouter from "./routes/timetables";

const app = express();
const PORT = Number(process.env.PORT || 4000);
const JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) throw new Error("JWT_SECRET is missing from .env");

app.use(helmet());
app.use(cors());
app.use(express.json({ limit: "1mb" }));
app.use("/api/schools", schoolsRouter);
app.use("/api/timetables", auth, timetablesRouter);

type AuthUser = { id: string; schoolId: string | null; role: string; email: string };
declare global {
  namespace Express { interface Request { auth?: AuthUser } }
}

function auth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Authentication required" }); return;
  }
  try {
    req.auth = jwt.verify(header.slice(7), JWT_SECRET!) as AuthUser;
    next();
  } catch {
    res.status(401).json({ error: "Invalid or expired token" });
  }
}
function requireAdmin(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (!req.auth || !["PLATFORM_ADMIN", "SCHOOL_ADMIN"].includes(req.auth.role)) {
    res.status(403).json({ error: "Administrator access required" }); return;
  }
  next();
}
function schoolId(req: express.Request) {
  if (req.auth?.role === "PLATFORM_ADMIN" && typeof req.query.schoolId === "string") return req.query.schoolId;
  return req.auth?.schoolId || "";
}
function fail(res: express.Response, error: unknown) {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
    return res.status(409).json({ error: "A record with these details already exists" });
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
    return res.status(404).json({ error: "Record not found" });
  }
  console.error(error);
  return res.status(500).json({ error: "Unexpected server error" });
}

app.get("/health", (_req, res) => res.json({ status: "ok", service: "Nagari Timetable API" }));

const authRouter = express.Router();
authRouter.post("/bootstrap", async (req, res) => {
  try {
    if (!process.env.BOOTSTRAP_KEY || req.header("x-bootstrap-key") !== process.env.BOOTSTRAP_KEY) {
      return res.status(403).json({ error: "Invalid bootstrap key" });
    }
    const schema = z.object({
      schoolName: z.string().trim().min(2).max(150),
      name: z.string().trim().min(2).max(100),
      email: z.string().email().transform(v => v.toLowerCase()),
      password: z.string().min(12).max(200)
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });
    const existing = await prisma.user.findUnique({ where: { email: parsed.data.email } });
    if (existing) return res.status(409).json({ error: "Email already exists" });
    const result = await prisma.$transaction(async tx => {
      const school = await tx.school.create({ data: { name: parsed.data.schoolName } });
      const user = await tx.user.create({
        data: {
          schoolId: school.id, name: parsed.data.name, email: parsed.data.email,
          passwordHash: await bcrypt.hash(parsed.data.password, 12), role: "SCHOOL_ADMIN"
        }
      });
      return { school, user };
    });
    return res.status(201).json({
      school: result.school,
      user: { id: result.user.id, name: result.user.name, email: result.user.email, role: result.user.role }
    });
  } catch (e) { return fail(res, e); }
});
authRouter.post("/bootstrap-platform", async (req, res) => {
  try {
    if (!process.env.BOOTSTRAP_KEY || req.header("x-bootstrap-key") !== process.env.BOOTSTRAP_KEY) {
      return res.status(403).json({ error: "Invalid bootstrap key" });
    }

    const schema = z.object({
      name: z.string().trim().min(2).max(100),
      email: z.string().email().transform(v => v.toLowerCase()),
      password: z.string().min(12).max(200)
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

    const existingPlatformAdmin = await prisma.user.count({
      where: { role: "PLATFORM_ADMIN" }
    });
    if (existingPlatformAdmin > 0) {
      return res.status(409).json({ error: "Platform administrator setup has already been completed" });
    }

    const existingEmail = await prisma.user.findUnique({
      where: { email: parsed.data.email }
    });
    if (existingEmail) return res.status(409).json({ error: "Email already exists" });

    const user = await prisma.user.create({
      data: {
        schoolId: null,
        name: parsed.data.name,
        email: parsed.data.email,
        passwordHash: await bcrypt.hash(parsed.data.password, 12),
        role: "PLATFORM_ADMIN"
      }
    });

    return res.status(201).json({
      message: "Platform administrator created",
      user: { id: user.id, name: user.name, email: user.email, role: user.role }
    });
  } catch (e) { return fail(res, e); }
});
authRouter.post("/login", async (req, res) => {
  try {
    const parsed = z.object({ email: z.string().email().transform(v => v.toLowerCase()), password: z.string().min(1) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Valid email and password required" });
    const user = await prisma.user.findUnique({ where: { email: parsed.data.email } });
    if (!user || !user.active || !(await bcrypt.compare(parsed.data.password, user.passwordHash))) {
      return res.status(401).json({ error: "Invalid email or password" });
    }
    const token = jwt.sign({ id: user.id, schoolId: user.schoolId, role: user.role, email: user.email }, JWT_SECRET!, { expiresIn: "12h" });
    return res.json({ token, expiresIn: 43200, user: { id: user.id, name: user.name, email: user.email, role: user.role, schoolId: user.schoolId } });
  } catch (e) { return fail(res, e); }
});
app.use("/api/auth", authRouter);

function platformOnly(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (req.auth?.role !== "PLATFORM_ADMIN") {
    res.status(403).json({ error: "Platform administrator access required" });
    return;
  }
  next();
}

app.get("/api/platform/overview", auth, platformOnly, async (_req, res) => {
  try {
    const [schools, users, schoolAdmins, teachers, students, schoolList] = await Promise.all([
      prisma.school.count(),
      prisma.user.count(),
      prisma.user.count({ where: { role: "SCHOOL_ADMIN" } }),
      prisma.user.count({ where: { role: "TEACHER" } }),
      prisma.user.count({ where: { role: "STUDENT" } }),
      prisma.school.findMany({
        orderBy: { name: "asc" },
        include: {
          _count: { select: { users: true, teachers: true, classes: true, students: true } }
        }
      })
    ]);

    return res.json({
      data: { totals: { schools, users, schoolAdmins, teachers, students }, schools: schoolList }
    });
  } catch (e) { return fail(res, e); }
});

app.post("/api/platform/schools", auth, platformOnly, async (req, res) => {
  try {
    const schema = z.object({
      schoolName: z.string().trim().min(2).max(150),
      timezone: z.string().trim().min(1).max(100).default("Africa/Lagos"),
      adminName: z.string().trim().min(2).max(100),
      adminEmail: z.string().email().transform(v => v.toLowerCase()),
      adminPassword: z.string().min(12).max(200)
    });

    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

    const existing = await prisma.user.findUnique({
      where: { email: parsed.data.adminEmail }
    });
    if (existing) return res.status(409).json({ error: "The school administrator email already exists" });

    const passwordHash = await bcrypt.hash(parsed.data.adminPassword, 12);
    const result = await prisma.$transaction(async tx => {
      const school = await tx.school.create({
        data: { name: parsed.data.schoolName, timezone: parsed.data.timezone }
      });
      const admin = await tx.user.create({
        data: {
          schoolId: school.id,
          name: parsed.data.adminName,
          email: parsed.data.adminEmail,
          passwordHash,
          role: "SCHOOL_ADMIN"
        }
      });
      return { school, admin };
    });

    return res.status(201).json({
      data: {
        school: result.school,
        administrator: {
          id: result.admin.id,
          name: result.admin.name,
          email: result.admin.email,
          role: result.admin.role,
          schoolId: result.admin.schoolId
        }
      }
    });
  } catch (e) { return fail(res, e); }
});


app.get("/api/me", auth, (req, res) => res.json({ user: req.auth }));

app.get("/api/schools", auth, async (req, res) => {
  try {
    if (req.auth!.role === "PLATFORM_ADMIN") {
      return res.json({ data: await prisma.school.findMany({ orderBy: { name: "asc" } }) });
    }
    if (!req.auth!.schoolId) return res.status(403).json({ error: "No school assigned" });
    return res.json({ data: await prisma.school.findMany({ where: { id: req.auth!.schoolId } }) });
  } catch (e) { return fail(res, e); }
});
app.post("/api/schools", auth, requireAdmin, async (req, res) => {
  try {
    if (req.auth!.role !== "PLATFORM_ADMIN") return res.status(403).json({ error: "Only platform administrators can create schools" });
    const p = z.object({ name: z.string().trim().min(2).max(150), timezone: z.string().default("Africa/Lagos") }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.flatten() });
    return res.status(201).json({ data: await prisma.school.create({ data: p.data }) });
  } catch (e) { return fail(res, e); }
});


// Reject invalid clock times and any period that overlaps an
// existing period or break on the same school day.
async function findPeriodTimingConflict(
  schoolId: string,
  candidate: {
    dayOfWeek: number;
    startTime: string;
    endTime: string;
  },
  excludeId?: string,
): Promise<string | null> {
  const timeToMinutes = (value: string): number | null => {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
    const [hours, minutes] = value.split(":").map(Number);
    return hours * 60 + minutes;
  };

  const start = timeToMinutes(candidate.startTime);
  const end = timeToMinutes(candidate.endTime);

  if (start === null || end === null) {
    return "Invalid clock time. Use the 24-hour HH:mm format, for example 08:00.";
  }

  if (start >= end) {
    return "The period end time must be later than its start time.";
  }

  const existingPeriods = await prisma.period.findMany({
    where: {
      schoolId,
      dayOfWeek: candidate.dayOfWeek,
      ...(excludeId ? { id: { not: excludeId } } : {}),
    },
    orderBy: { startTime: "asc" },
  });

  for (const existing of existingPeriods) {
    const existingStart = timeToMinutes(existing.startTime);
    const existingEnd = timeToMinutes(existing.endTime);

    if (existingStart === null || existingEnd === null) continue;

    if (start < existingEnd && end > existingStart) {
      const dayNames = [
        "Monday", "Tuesday", "Wednesday", "Thursday",
        "Friday", "Saturday", "Sunday",
      ];

      const day = dayNames[candidate.dayOfWeek - 1] ?? "Selected day";

      return `${day} has a time conflict. ${candidate.startTime}–${candidate.endTime} overlaps with "${existing.name}" (${existing.startTime}–${existing.endTime}). Choose a different time.`;
    }
  }

  return null;
}
const resourceSchemas: Record<string, z.ZodTypeAny> = {
  teachers: z.object({ name: z.string().trim().min(2).max(120), email: z.string().email().optional(), qualification: z.string().max(200).optional(), available: z.boolean().optional() }),
  classes: z.object({ name: z.string().trim().min(1).max(100), level: z.string().max(80).optional(), capacity: z.number().int().positive().optional(), weeklyAvailablePeriods: z.number().int().min(1).max(100).nullable().optional() }),
  subjects: z.object({ name: z.string().trim().min(1).max(100), code: z.string().max(30).optional() }),
  rooms: z.object({ name: z.string().trim().min(1).max(100), roomType: z.string().max(80).optional(), capacity: z.number().int().positive().optional() }),
  periods: z.object({ name: z.string().trim().min(1).max(80), dayOfWeek: z.number().int().min(1).max(7), startTime: z.string().regex(/^\d{2}:\d{2}$/), endTime: z.string().regex(/^\d{2}:\d{2}$/), order: z.number().int().positive(), isBreak: z.boolean().optional(), breakType: z.string().max(40).nullable().optional() })
};
const delegates: Record<string, any> = { teachers: prisma.teacher, classes: prisma.schoolClass, subjects: prisma.subject, rooms: prisma.room, periods: prisma.period };
for (const resource of Object.keys(resourceSchemas)) {
  const router = express.Router();
  router.get("/", async (req, res) => {
    try {
      const sid = schoolId(req);
      if (!sid) return res.status(400).json({ error: "schoolId is required for platform administrators" });
      return res.json({ data: await delegates[resource].findMany({ where: { schoolId: sid }, orderBy: resource === "periods" ? [{ dayOfWeek: "asc" }, { order: "asc" }] : { createdAt: "desc" } }) });
    } catch (e) { return fail(res, e); }
  });
  router.post("/", requireAdmin, async (req, res) => {
    try {
      const sid = schoolId(req);
      if (!sid) return res.status(400).json({ error: "A school must be selected" });
      const p = (resourceSchemas[resource] as any).safeParse(req.body);
      if (!p.success) return res.status(400).json({ error: p.error.flatten() });
      if (resource === "periods") {
        const conflict = await findPeriodTimingConflict(sid, p.data);
        if (conflict) {
          return res.status(409).json({
            error: conflict,
            code: "PERIOD_TIME_CONFLICT",
          });
        }
      }
      return res.status(201).json({ data: await delegates[resource].create({ data: { ...p.data, schoolId: sid } }) });
    } catch (e) { return fail(res, e); }
  });
  router.patch("/:id", requireAdmin, async (req, res) => {
    try {
      const sid = schoolId(req);
      const p = (resourceSchemas[resource] as any).partial().safeParse(req.body);
      if (!p.success) return res.status(400).json({ error: p.error.flatten() });
      const found = await delegates[resource].findFirst({ where: { id: String(req.params.id), schoolId: sid } });
      if (!found) return res.status(404).json({ error: "Record not found" });
      if (resource === "periods") {
        const conflict = await findPeriodTimingConflict(
          sid,
          {
            dayOfWeek: p.data.dayOfWeek ?? found.dayOfWeek,
            startTime: p.data.startTime ?? found.startTime,
            endTime: p.data.endTime ?? found.endTime,
          },
          found.id,
        );
        if (conflict) {
          return res.status(409).json({
            error: conflict,
            code: "PERIOD_TIME_CONFLICT",
          });
        }
      }
      return res.json({ data: await delegates[resource].update({ where: { id: found.id }, data: p.data }) });
    } catch (e) { return fail(res, e); }
  });
  router.delete("/:id", requireAdmin, async (req, res) => {
    try {
      const sid = schoolId(req);
      const found = await delegates[resource].findFirst({ where: { id: String(req.params.id), schoolId: sid } });
      if (!found) return res.status(404).json({ error: "Record not found" });
      await delegates[resource].delete({ where: { id: found.id } });
      return res.status(204).end();
    } catch (e) { return fail(res, e); }
  });
  app.use(`/api/${resource}`, auth, router);
}

/* API_SUBJECT_REQUIREMENTS_AND_TEACHER_DASHBOARD */

// Weekly subject-period requirements, configurable by school administrators
// and platform administrators acting within a selected school.
app.get("/api/subject-requirements", auth, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "Select a school first" });

    const classId = typeof req.query.classId === "string" ? req.query.classId : undefined;
    if (classId) {
      const schoolClass = await prisma.schoolClass.findFirst({
        where: { id: classId, schoolId: sid }
      });
      if (!schoolClass) return res.status(404).json({ error: "Class not found in this school" });
    }

    const data = await prisma.subjectRequirement.findMany({
      where: { schoolId: sid, ...(classId ? { classId } : {}) },
      include: {
        schoolClass: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true, code: true } }
      },
      orderBy: [{ classId: "asc" }, { subjectId: "asc" }]
    });
    return res.json({ data });
  } catch (e) { return fail(res, e); }
});

app.post("/api/subject-requirements", auth, requireAdmin, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "Select a school first" });

    const parsed = z.object({
      classId: z.string().min(1),
      subjectId: z.string().min(1),
      periodsPerWeek: z.number().int().min(1).max(50),
      allowDoublePeriod: z.boolean().optional()
    }).safeParse(req.body);

    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

    const [schoolClass, subject] = await Promise.all([
      prisma.schoolClass.findFirst({ where: { id: parsed.data.classId, schoolId: sid } }),
      prisma.subject.findFirst({ where: { id: parsed.data.subjectId, schoolId: sid } })
    ]);

    if (!schoolClass) return res.status(400).json({ error: "Class does not belong to the selected school" });
    if (!subject) return res.status(400).json({ error: "Subject does not belong to the selected school" });

    const data = await prisma.subjectRequirement.upsert({
      where: {
        classId_subjectId: {
          classId: parsed.data.classId,
          subjectId: parsed.data.subjectId
        }
      },
      create: {
        schoolId: sid,
        classId: parsed.data.classId,
        subjectId: parsed.data.subjectId,
        periodsPerWeek: parsed.data.periodsPerWeek,
        allowDoublePeriod: parsed.data.allowDoublePeriod ?? false
      },
      update: {
        periodsPerWeek: parsed.data.periodsPerWeek,
        ...(parsed.data.allowDoublePeriod === undefined
          ? {}
          : { allowDoublePeriod: parsed.data.allowDoublePeriod })
      },
      include: {
        schoolClass: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true, code: true } }
      }
    });

    return res.status(200).json({ data, message: "Weekly subject requirement saved" });
  } catch (e) { return fail(res, e); }
});

app.patch("/api/subject-requirements/:id", auth, requireAdmin, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "Select a school first" });

    const parsed = z.object({
      periodsPerWeek: z.number().int().min(1).max(50).optional(),
      allowDoublePeriod: z.boolean().optional()
    }).refine(v => Object.keys(v).length > 0).safeParse(req.body);

    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

    const existing = await prisma.subjectRequirement.findFirst({
      where: { id: String(req.params.id), schoolId: sid }
    });
    if (!existing) return res.status(404).json({ error: "Subject requirement not found" });

    const data = await prisma.subjectRequirement.update({
      where: { id: existing.id },
      data: parsed.data
    });
    return res.json({ data });
  } catch (e) { return fail(res, e); }
});

app.delete("/api/subject-requirements/:id", auth, requireAdmin, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "Select a school first" });

    const existing = await prisma.subjectRequirement.findFirst({
      where: { id: String(req.params.id), schoolId: sid }
    });
    if (!existing) return res.status(404).json({ error: "Subject requirement not found" });

    await prisma.subjectRequirement.delete({ where: { id: existing.id } });
    return res.status(204).end();
  } catch (e) { return fail(res, e); }
});

// Teacher-subject qualifications used by the timetable generator.
app.get("/api/teacher-subjects", auth, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "Select a school first" });

    const data = await prisma.teacherSubject.findMany({
      where: { schoolId: sid },
      include: {
        teacher: { select: { id: true, name: true, email: true, available: true } },
        subject: { select: { id: true, name: true, code: true } }
      },
      orderBy: [{ teacherId: "asc" }, { subjectId: "asc" }]
    });
    return res.json({ data });
  } catch (e) { return fail(res, e); }
});

app.post("/api/teacher-subjects", auth, requireAdmin, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "Select a school first" });

    const parsed = z.object({
      teacherId: z.string().min(1),
      subjectId: z.string().min(1)
    }).safeParse(req.body);

    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

    const [teacher, subject] = await Promise.all([
      prisma.teacher.findFirst({ where: { id: parsed.data.teacherId, schoolId: sid } }),
      prisma.subject.findFirst({ where: { id: parsed.data.subjectId, schoolId: sid } })
    ]);

    if (!teacher) return res.status(400).json({ error: "Teacher does not belong to the selected school" });
    if (!subject) return res.status(400).json({ error: "Subject does not belong to the selected school" });

    const data = await prisma.teacherSubject.upsert({
      where: {
        teacherId_subjectId: {
          teacherId: parsed.data.teacherId,
          subjectId: parsed.data.subjectId
        }
      },
      create: {
        schoolId: sid,
        teacherId: parsed.data.teacherId,
        subjectId: parsed.data.subjectId
      },
      update: {},
      include: {
        teacher: { select: { id: true, name: true } },
        subject: { select: { id: true, name: true } }
      }
    });

    return res.status(200).json({ data, message: "Teacher assigned to subject" });
  } catch (e) { return fail(res, e); }
});

app.delete("/api/teacher-subjects/:id", auth, requireAdmin, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "Select a school first" });

    const existing = await prisma.teacherSubject.findFirst({
      where: { id: String(req.params.id), schoolId: sid }
    });
    if (!existing) return res.status(404).json({ error: "Teacher-subject assignment not found" });

    await prisma.teacherSubject.delete({ where: { id: existing.id } });
    return res.status(204).end();
  } catch (e) { return fail(res, e); }
});

// Create login credentials for an existing teacher record.
app.post("/api/teachers/:id/account", auth, requireAdmin, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "Select a school first" });

    const parsed = z.object({
      email: z.string().email().transform(v => v.toLowerCase()).optional(),
      password: z.string().min(10).max(128)
    }).safeParse(req.body);

    if (!parsed.success) return res.status(400).json({ error: parsed.error.flatten() });

    const teacher = await prisma.teacher.findFirst({
      where: { id: String(req.params.id), schoolId: sid }
    });
    if (!teacher) return res.status(404).json({ error: "Teacher not found in this school" });
    if (teacher.userId) return res.status(409).json({ error: "This teacher already has a login account" });

    const email = parsed.data.email || teacher.email?.toLowerCase();
    if (!email) return res.status(400).json({ error: "Provide an email address for the teacher" });

    const existingUser = await prisma.user.findUnique({ where: { email } });
    if (existingUser) return res.status(409).json({ error: "That email already belongs to an account" });

    const passwordHash = await bcrypt.hash(parsed.data.password, 12);
    const result = await prisma.$transaction(async tx => {
      const user = await tx.user.create({
        data: {
          schoolId: sid,
          name: teacher.name,
          email,
          passwordHash,
          role: "TEACHER",
          active: true
        }
      });
      const updatedTeacher = await tx.teacher.update({
        where: { id: teacher.id },
        data: { userId: user.id, email }
      });
      return {
        teacher: updatedTeacher,
        user: { id: user.id, name: user.name, email: user.email, role: user.role }
      };
    });

    return res.status(201).json({
      message: "Teacher login created",
      data: result
    });
  } catch (e) { return fail(res, e); }
});

// Teachers can only see their own timetable and lesson records.
app.get("/api/teacher/dashboard", auth, async (req, res) => {
  try {
    if (req.auth!.role !== "TEACHER") {
      return res.status(403).json({ error: "Teacher access required" });
    }

    const teacher = await prisma.teacher.findUnique({
      where: { userId: req.auth!.id }
    });
    if (!teacher || !teacher.available) {
      return res.status(404).json({ error: "No active teacher profile is linked to this account" });
    }

    const [timetableSlots, lessons, subjects] = await Promise.all([
      prisma.timetableSlot.findMany({
        where: {
          teacherId: teacher.id,
          timetable: { status: "PUBLISHED" }
        },
        include: {
          timetable: { select: { id: true, name: true, weekStart: true, status: true } },
          schoolClass: { select: { id: true, name: true } },
          subject: { select: { id: true, name: true, code: true } },
          period: true,
          room: { select: { id: true, name: true } }
        },
        orderBy: [{ dayOfWeek: "asc" }, { period: { order: "asc" } }]
      }),
      prisma.lesson.findMany({
        where: { teacherId: teacher.id, schoolId: teacher.schoolId },
        include: {
          schoolClass: { select: { id: true, name: true } },
          subject: { select: { id: true, name: true } },
          period: true,
          room: { select: { id: true, name: true } },
          attendance: true
        },
        orderBy: { date: "desc" },
        take: 100
      }),
      prisma.teacherSubject.findMany({
        where: { teacherId: teacher.id, schoolId: teacher.schoolId },
        include: { subject: { select: { id: true, name: true, code: true } } }
      })
    ]);

    return res.json({
      data: {
        teacher: { id: teacher.id, name: teacher.name, email: teacher.email },
        subjects: subjects.map(item => item.subject),
        timetableSlots,
        lessons
      }
    });
  } catch (e) { return fail(res, e); }
});
const lessonInput = z.object({
  classId: z.string(), subjectId: z.string(), teacherId: z.string(),
  roomId: z.string().optional().nullable(), periodId: z.string(),
  date: z.string().datetime(), notes: z.string().max(1000).optional()
});
app.get("/api/lessons", auth, async (req, res) => {
  try {
    const sid = schoolId(req);
    if (!sid) return res.status(400).json({ error: "schoolId is required" });
    const from = typeof req.query.from === "string" ? new Date(req.query.from) : undefined;
    const to = typeof req.query.to === "string" ? new Date(req.query.to) : undefined;
    return res.json({ data: await prisma.lesson.findMany({
      where: { schoolId: sid, ...(from || to ? { date: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } } : {}) },
      include: { class: true, subject: true, teacher: true, room: true, period: true },
      orderBy: [{ date: "asc" }, { period: { order: "asc" } }]
    }) });
  } catch (e) { return fail(res, e); }
});
app.post("/api/lessons", auth, requireAdmin, async (req, res) => {
  try {
    const sid = schoolId(req);
    const p = lessonInput.safeParse(req.body);
    if (!sid || !p.success) return res.status(400).json({ error: p.success ? "School is required" : p.error.flatten() });
    const d = p.data;
    const date = new Date(d.date);
    const day = ((date.getUTCDay() + 6) % 7) + 1;
    const period = await prisma.period.findFirst({ where: { id: d.periodId, schoolId: sid } });
    if (!period || period.dayOfWeek !== day) return res.status(400).json({ error: "Period does not belong to this school or weekday" });
    const [cls, subject, teacher, room] = await Promise.all([
      prisma.schoolClass.findFirst({ where: { id: d.classId, schoolId: sid } }),
      prisma.subject.findFirst({ where: { id: d.subjectId, schoolId: sid } }),
      prisma.teacher.findFirst({ where: { id: d.teacherId, schoolId: sid, available: true } }),
      d.roomId ? prisma.room.findFirst({ where: { id: d.roomId, schoolId: sid } }) : Promise.resolve(null)
    ]);
    if (!cls || !subject || !teacher || (d.roomId && !room)) return res.status(400).json({ error: "Class, subject, teacher and room must belong to this school; teacher must be available" });
    const conflicts = await prisma.lesson.findMany({
      where: { schoolId: sid, date, periodId: d.periodId, status: { notIn: ["CANCELLED"] },
        OR: [{ classId: d.classId }, { teacherId: d.teacherId }, ...(d.roomId ? [{ roomId: d.roomId }] : [])] }
    });
    if (conflicts.length) return res.status(409).json({ error: "Timetable conflict: class, teacher, or room is already booked in this period", conflicts: conflicts.map(x => x.id) });
    const lesson = await prisma.lesson.create({ data: { ...d, roomId: d.roomId || null, schoolId: sid, date } });
    await prisma.lessonEvent.create({ data: { schoolId: sid, lessonId: lesson.id, eventType: "CREATED", actorId: req.auth!.id } });
    return res.status(201).json({ data: lesson });
  } catch (e) { return fail(res, e); }
});
app.patch("/api/lessons/:id/status", auth, async (req, res) => {
  try {
    const sid = schoolId(req);
    const p = z.object({ status: z.enum(["SCHEDULED","IN_PROGRESS","COMPLETED","MISSED","CANCELLED","SUBSTITUTED","RESCHEDULED"]), notes: z.string().max(1000).optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.flatten() });
    const lesson = await prisma.lesson.findFirst({ where: { id: String(req.params.id), schoolId: sid } });
    if (!lesson) return res.status(404).json({ error: "Lesson not found" });
    const updated = await prisma.lesson.update({ where: { id: lesson.id }, data: p.data });
    await prisma.lessonEvent.create({ data: { schoolId: sid, lessonId: lesson.id, eventType: "STATUS_CHANGED", actorId: req.auth!.id, details: p.data } });
    return res.json({ data: updated });
  } catch (e) { return fail(res, e); }
});

app.post("/api/lessons/:id/attendance", auth, async (req, res) => {
  try {
    const sid = schoolId(req);
    const p = z.object({ records: z.array(z.object({ studentId: z.string(), status: z.enum(["PRESENT","ABSENT","LATE","EXCUSED"]), note: z.string().max(500).optional() })).min(1).max(500) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.flatten() });
    const lesson = await prisma.lesson.findFirst({ where: { id: String(req.params.id), schoolId: sid } });
    if (!lesson) return res.status(404).json({ error: "Lesson not found" });
    const studentIds = p.data.records.map(r => r.studentId);
    const students = await prisma.student.findMany({ where: { id: { in: studentIds }, schoolId: sid } });
    if (students.length !== new Set(studentIds).size) return res.status(400).json({ error: "Every student must belong to this school" });
    const data = await prisma.$transaction(p.data.records.map(r => prisma.attendance.upsert({
      where: { lessonId_studentId: { lessonId: lesson.id, studentId: r.studentId } },
      create: { lessonId: lesson.id, studentId: r.studentId, status: r.status, note: r.note, markedBy: req.auth!.id },
      update: { status: r.status, note: r.note, markedBy: req.auth!.id, markedAt: new Date() }
    })));
    return res.json({ data });
  } catch (e) { return fail(res, e); }
});
app.get("/api/lessons/:id/attendance", auth, async (req, res) => {
  try {
    const lesson = await prisma.lesson.findFirst({ where: { id: String(req.params.id), schoolId: schoolId(req) } });
    if (!lesson) return res.status(404).json({ error: "Lesson not found" });
    return res.json({ data: await prisma.attendance.findMany({ where: { lessonId: lesson.id }, include: { student: true }, orderBy: { student: { name: "asc" } } }) });
  } catch (e) { return fail(res, e); }
});

app.get("/api/lessons/:id/history", auth, async (req, res) => {
  try {
    const lesson = await prisma.lesson.findFirst({ where: { id: String(req.params.id), schoolId: schoolId(req) } });
    if (!lesson) return res.status(404).json({ error: "Lesson not found" });
    return res.json({ data: await prisma.lessonEvent.findMany({ where: { lessonId: lesson.id, schoolId: lesson.schoolId }, orderBy: { createdAt: "desc" } }) });
  } catch (e) { return fail(res, e); }
});

app.post("/api/lessons/:id/substitutions", auth, async (req, res) => {
  try {
    const sid = schoolId(req);
    const p = z.object({ substituteTeacherId: z.string(), reason: z.string().max(500).optional() }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.flatten() });
    const lesson = await prisma.lesson.findFirst({ where: { id: String(req.params.id), schoolId: sid } });
    const teacher = await prisma.teacher.findFirst({ where: { id: p.data.substituteTeacherId, schoolId: sid, available: true } });
    if (!lesson || !teacher) return res.status(404).json({ error: "Lesson or available substitute teacher not found" });
    if (lesson.teacherId === teacher.id) return res.status(400).json({ error: "Substitute must be a different teacher" });
    const conflict = await prisma.lesson.findFirst({ where: { schoolId: sid, teacherId: teacher.id, date: lesson.date, periodId: lesson.periodId, status: { not: "CANCELLED" } } });
    if (conflict) return res.status(409).json({ error: "Substitute teacher has a timetable conflict" });
    const result = await prisma.substitution.create({ data: { lessonId: lesson.id, substituteTeacherId: teacher.id, reason: p.data.reason, requestedBy: req.auth!.id } });
    await prisma.lessonEvent.create({ data: { schoolId: sid, lessonId: lesson.id, eventType: "SUBSTITUTION_REQUESTED", actorId: req.auth!.id, details: { substitutionId: result.id } } });
    return res.status(201).json({ data: result });
  } catch (e) { return fail(res, e); }
});
app.patch("/api/substitutions/:id/decision", auth, requireAdmin, async (req, res) => {
  try {
    const p = z.object({ decision: z.enum(["APPROVED","REJECTED","ACCEPTED","DECLINED"]) }).safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.flatten() });
    const sid = schoolId(req);
    const sub = await prisma.substitution.findFirst({ where: { id: String(req.params.id), lesson: { schoolId: sid } }, include: { lesson: true } });
    if (!sub) return res.status(404).json({ error: "Substitution not found" });
    const updated = await prisma.substitution.update({ where: { id: sub.id }, data: { status: p.data.decision, reviewedBy: req.auth!.id } });
    if (p.data.decision === "APPROVED") {
      await prisma.lesson.update({ where: { id: sub.lessonId }, data: { teacherId: sub.substituteTeacherId, status: "SUBSTITUTED" } });
    }
    await prisma.lessonEvent.create({ data: { schoolId: sid, lessonId: sub.lessonId, eventType: "SUBSTITUTION_DECISION", actorId: req.auth!.id, details: { decision: p.data.decision } } });
    return res.json({ data: updated });
  } catch (e) { return fail(res, e); }
});

app.get("/api/substitutions", auth, async (req, res) => {
  try {
    const sid = schoolId(req);
    return res.json({ data: await prisma.substitution.findMany({ where: { lesson: { schoolId: sid } }, include: { lesson: { include: { class: true, subject: true, teacher: true, period: true } }, substituteTeacher: true }, orderBy: { createdAt: "desc" } }) });
  } catch (e) { return fail(res, e); }
});

app.use((req, res) => res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` }));
app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error(err);
  res.status(500).json({ error: "Unexpected server error" });
});

app.listen(PORT, "0.0.0.0", () => console.log(`Nagari Timetable API listening on port ${PORT}`));


