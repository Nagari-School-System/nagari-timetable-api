
import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { prisma } from "../db";

const router = Router();

type AuthRequest = Request & {
  auth?: {
    id: string;
    schoolId: string | null;
    role: string;
    email: string;
  };
};

function getSchoolId(req: Request): string {
  const user = (req as AuthRequest).auth;
  if (!user) return "";
  if (user.role === "PLATFORM_ADMIN") {
    return typeof req.query.schoolId === "string" ? req.query.schoolId : "";
  }
  return user.schoolId || "";
}

function adminOnly(req: Request, res: Response): boolean {
  const user = (req as AuthRequest).auth;
  if (!user || !["PLATFORM_ADMIN", "SCHOOL_ADMIN"].includes(user.role)) {
    res.status(403).json({ error: "Administrator access required" });
    return false;
  }
  if (user.role === "SCHOOL_ADMIN" && !user.schoolId) {
    res.status(403).json({ error: "No school assigned" });
    return false;
  }
  return true;
}

function fail(res: Response, error: unknown) {
  console.error(error);
  return res.status(500).json({ error: "Unexpected server error" });
}

function mondayOf(value: Date): Date {
  const date = new Date(Date.UTC(
    value.getUTCFullYear(),
    value.getUTCMonth(),
    value.getUTCDate(),
  ));
  const weekday = date.getUTCDay();
  date.setUTCDate(date.getUTCDate() - (weekday === 0 ? 6 : weekday - 1));
  return date;
}

function dayNumber(date: Date): number {
  return ((date.getUTCDay() + 6) % 7) + 1;
}

const generateSchema = z.object({
  schoolId: z.string().optional(),
  name: z.string().trim().min(2).max(120).default("Weekly timetable"),
  weekStart: z.string().datetime({ offset: true }),
  classIds: z.array(z.string()).optional(),
});

const slotSchema = z.object({
  classId: z.string().min(1),
  subjectId: z.string().min(1),
  teacherId: z.string().min(1),
  roomId: z.string().nullable().optional(),
  periodId: z.string().min(1),
  dayOfWeek: z.number().int().min(1).max(7),
});

async function validateSlot(
  schoolId: string,
  timetableId: string,
  input: z.infer<typeof slotSchema>,
  excludeSlotId?: string,
) {
  const [schoolClass, subject, teacher, period, room] = await Promise.all([
    prisma.schoolClass.findFirst({
      where: { id: input.classId, schoolId },
    }),
    prisma.subject.findFirst({
      where: { id: input.subjectId, schoolId },
    }),
    prisma.teacher.findFirst({
      where: { id: input.teacherId, schoolId, available: true },
    }),
    prisma.period.findFirst({
      where: { id: input.periodId, schoolId },
    }),
    input.roomId
      ? prisma.room.findFirst({
          where: { id: input.roomId, schoolId },
        })
      : Promise.resolve(null),
  ]);

  if (!schoolClass || !subject || !teacher || !period) {
    return {
      error: "Class, subject, teacher and period must belong to this school; teacher must be available",
    };
  }

  if (input.roomId && !room) {
    return { error: "Room does not belong to this school" };
  }

  if (period.isBreak) {
    return { error: "Lessons cannot be scheduled during a break" };
  }

  if (period.dayOfWeek !== input.dayOfWeek) {
    return { error: "Selected period does not match the selected weekday" };
  }

  if (room?.capacity && schoolClass.capacity && room.capacity < schoolClass.capacity) {
    return { error: "Room capacity is smaller than the class capacity" };
  }

  const conflict = await prisma.timetableSlot.findFirst({
    where: {
      timetableId,
      ...(excludeSlotId ? { id: { not: excludeSlotId } } : {}),
      dayOfWeek: input.dayOfWeek,
      periodId: input.periodId,
      OR: [
        { classId: input.classId },
        { teacherId: input.teacherId },
        ...(input.roomId ? [{ roomId: input.roomId }] : []),
      ],
    },
    select: { id: true, classId: true, teacherId: true, roomId: true },
  });

  if (conflict) {
    return {
      error: "Timetable conflict: class, teacher or room is already booked in this period",
      conflict,
    };
  }

  return { schoolClass, subject, teacher, period, room };
}

// List timetables for a school.
router.get("/", async (req, res) => {
  try {
    const sid = getSchoolId(req);
    if (!sid) {
      return res.status(400).json({ error: "schoolId is required for platform administrators" });
    }

    const data = await prisma.timetable.findMany({
      where: { schoolId: sid },
      include: { _count: { select: { slots: true } } },
      orderBy: [{ weekStart: "desc" }, { createdAt: "desc" }],
    });

    return res.json({ data });
  } catch (error) {
    return fail(res, error);
  }
});

// Get a timetable with its complete weekly arrangement.
router.get("/:id", async (req, res) => {
  try {
    const sid = getSchoolId(req);
    if (!sid) {
      return res.status(400).json({ error: "schoolId is required for platform administrators" });
    }

    const data = await prisma.timetable.findFirst({
      where: { id: req.params.id, schoolId: sid },
      include: {
        slots: {
          include: {
            schoolClass: true,
            subject: true,
            teacher: true,
            room: true,
            period: true,
          },
          orderBy: [{ dayOfWeek: "asc" }, { period: { order: "asc" } }],
        },
      },
    });

    if (!data) return res.status(404).json({ error: "Timetable not found" });
    return res.json({ data });
  } catch (error) {
    return fail(res, error);
  }
});

// Generate a weekly draft using class subject requirements.
router.post("/:id/revise", async (req, res) => {
  try {
    if (!adminOnly(req, res)) return;

    const sid = getSchoolId(req);
    if (!sid) {
      return res.status(400).json({ error: "A school must be selected" });
    }

    const source = await prisma.timetable.findFirst({
      where: {
        id: String(req.params.id),
        schoolId: sid,
        status: "PUBLISHED",
      },
      include: { slots: true },
    });

    if (!source) {
      return res.status(404).json({
        error: "Published timetable not found. Only a published timetable can be revised.",
      });
    }

    const revision = await prisma.$transaction(async (tx) => {
      const draft = await tx.timetable.create({
        data: {
          schoolId: sid,
          name: `${source.name} - Revision ${new Date().toISOString().slice(0, 10)}`,
          weekStart: source.weekStart,
          status: "DRAFT",
          generatedAt: new Date(),
        },
      });

      if (source.slots.length > 0) {
        await tx.timetableSlot.createMany({
          data: source.slots.map((slot) => ({
            schoolId: sid,
            timetableId: draft.id,
            classId: slot.classId,
            subjectId: slot.subjectId,
            teacherId: slot.teacherId,
            roomId: slot.roomId,
            periodId: slot.periodId,
            dayOfWeek: slot.dayOfWeek,
          })),
        });
      }

      return tx.timetable.findUnique({
        where: { id: draft.id },
        include: {
          slots: {
            include: {
              schoolClass: true,
              subject: true,
              teacher: true,
              room: true,
              period: true,
            },
            orderBy: [{ dayOfWeek: "asc" }, { period: { order: "asc" } }],
          },
        },
      });
    });

    return res.status(201).json({
      data: revision,
      message: "Revision draft created. The published timetable remains unchanged.",
    });
  } catch (error) {
    return fail(res, error);
  }
});
router.post("/generate", async (req, res) => {
  try {
    if (!adminOnly(req, res)) return;

    const sid = getSchoolId(req);
    const parsed = generateSchema.safeParse(req.body);

    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }

    if (!sid) {
      return res.status(400).json({ error: "A school must be selected" });
    }

    const weekStart = mondayOf(new Date(parsed.data.weekStart));
    const nextWeekStart = new Date(weekStart);
    nextWeekStart.setUTCDate(nextWeekStart.getUTCDate() + 7);

    // Do not generate a duplicate timetable for an already-published school week.
    const existingPublished = await prisma.timetable.findFirst({
      where: {
        schoolId: sid,
        status: "PUBLISHED",
        weekStart: {
          gte: weekStart,
          lt: nextWeekStart,
        },
      },
      orderBy: { publishedAt: "desc" },
      select: {
        id: true,
        name: true,
        weekStart: true,
        publishedAt: true,
      },
    });

    if (existingPublished) {
      return res.status(409).json({
        error: `A published timetable already exists for the week starting ${weekStart.toISOString().slice(0, 10)}. Open the existing timetable instead of generating a duplicate.`,
        code: "PUBLISHED_TIMETABLE_EXISTS",
        existingTimetable: existingPublished,
      });
    }

    const classes = await prisma.schoolClass.findMany({
      where: {
        schoolId: sid,
        ...(parsed.data.classIds?.length
          ? { id: { in: parsed.data.classIds } }
          : {}),
      },
      include: {
        subjectRequirements: {
          include: { subject: true },
        },
      },
      orderBy: { name: "asc" },
    });

    if (!classes.length) {
      return res.status(400).json({ error: "No classes found for this school and selection" });
    }

    if (
      parsed.data.classIds &&
      classes.length !== new Set(parsed.data.classIds).size
    ) {
      return res.status(400).json({
        error: "One or more selected classes do not belong to this school",
      });
    }

    const [periods, teachers, rooms, teacherSubjects] = await Promise.all([
      prisma.period.findMany({
        where: { schoolId: sid, isBreak: false },
        orderBy: [{ dayOfWeek: "asc" }, { order: "asc" }],
      }),
      prisma.teacher.findMany({
        where: { schoolId: sid, available: true },
        orderBy: { name: "asc" },
      }),
      prisma.room.findMany({
        where: { schoolId: sid },
        orderBy: { name: "asc" },
      }),
      prisma.teacherSubject.findMany({
        where: { schoolId: sid },
      }),
    ]);

    if (!periods.length || !teachers.length) {
      return res.status(400).json({
        error: "Configure teaching periods and available teachers before generating a timetable",
      });
    }

    const qualifications = new Set(
      teacherSubjects.map((item) => `${item.teacherId}:${item.subjectId}`),
    );

    const requirements = classes.flatMap((schoolClass) =>
      schoolClass.subjectRequirements.map((requirement) => ({
        classId: schoolClass.id,
        className: schoolClass.name,
        classCapacity: schoolClass.capacity,
        subjectId: requirement.subjectId,
        subjectName: requirement.subject.name,
        required: requirement.periodsPerWeek,
        allowDouble: requirement.allowDoublePeriod,
      })),
    );

    if (!requirements.length) {
      return res.status(400).json({
        error: "Add weekly subject requirements to classes before generating a timetable",
      });
    }

    const requiredPeriodsByClass = new Map<string, number>();

    for (const requirement of requirements) {
      requiredPeriodsByClass.set(
        requirement.classId,
        (requiredPeriodsByClass.get(requirement.classId) || 0) +
          requirement.required,
      );
    }

    const capacityIssues = classes.flatMap((schoolClass) => {
      const capacity = schoolClass.weeklyAvailablePeriods;
      const requiredPeriods =
        requiredPeriodsByClass.get(schoolClass.id) || 0;

      if (capacity == null || requiredPeriods <= capacity) {
        return [];
      }

      return [{
        classId: schoolClass.id,
        className: schoolClass.name,
        weeklyAvailablePeriods: capacity,
        requiredPeriods,
        excessPeriods: requiredPeriods - capacity,
      }];
    });

    if (capacityIssues.length) {
      return res.status(400).json({
        error:
          "Subject requirements exceed one or more classes' weekly available-period capacity.",
        code: "WEEKLY_CAPACITY_EXCEEDED",
        classes: capacityIssues,
      });
    }

    for (const requirement of requirements) {
      if (!Number.isInteger(requirement.required) || requirement.required < 1) {
        return res.status(400).json({
          error: `Invalid weekly frequency for ${requirement.subjectName} in ${requirement.className}`,
        });
      }
    }

    // Track every occupied class, teacher and room slot.
    const classBusy = new Set<string>();
    const teacherBusy = new Set<string>();
    const roomBusy = new Set<string>();
    const subjectDays = new Set<string>();
    const teacherLoads = new Map<string, number>();

    const planned: Array<{
      schoolId: string;
      timetableId?: string;
      classId: string;
      subjectId: string;
      teacherId: string;
      roomId: string | null;
      periodId: string;
      dayOfWeek: number;
    }> = [];

    const unscheduled: Array<{
      className: string;
      subjectName: string;
      remaining: number;
      reason: string;
    }> = [];

    // Schedule the most demanding subjects first.
    requirements.sort((a, b) => b.required - a.required);

    for (const requirement of requirements) {
      let remaining = requirement.required;

      while (remaining > 0) {
        let placed = false;

        const candidatePeriods = periods.filter(
          (period) =>
            period.dayOfWeek >= 1 &&
            period.dayOfWeek <= 7 &&
            !classBusy.has(
              `${requirement.classId}:${period.dayOfWeek}:${period.id}`,
            ),
        );

        // Spread a subject over different days before repeating it.
        candidatePeriods.sort((a, b) => {
          const aRepeated = subjectDays.has(
            `${requirement.classId}:${requirement.subjectId}:${a.dayOfWeek}`,
          ) ? 1 : 0;
          const bRepeated = subjectDays.has(
            `${requirement.classId}:${requirement.subjectId}:${b.dayOfWeek}`,
          ) ? 1 : 0;
          return aRepeated - bRepeated || a.order - b.order;
        });

        for (const period of candidatePeriods) {
          const eligibleTeachers = teachers
            .filter((teacher) =>
              qualifications.has(`${teacher.id}:${requirement.subjectId}`),
            )
            .filter(
              (teacher) =>
                !teacherBusy.has(`${teacher.id}:${period.dayOfWeek}:${period.id}`),
            )
            .sort(
              (a, b) =>
                (teacherLoads.get(a.id) || 0) -
                (teacherLoads.get(b.id) || 0),
            );

          for (const teacher of eligibleTeachers) {
            const availableRooms = rooms
              .filter(
                (room) =>
                  !roomBusy.has(`${room.id}:${period.dayOfWeek}:${period.id}`),
              )
              .filter(
                (room) =>
                  !room.capacity ||
                  !requirement.classCapacity ||
                  room.capacity >= requirement.classCapacity,
              );

            // A lesson requires a suitable, unoccupied room.
            if (availableRooms.length === 0) continue;
            const room = availableRooms[0];

            planned.push({
              schoolId: sid,
              classId: requirement.classId,
              subjectId: requirement.subjectId,
              teacherId: teacher.id,
              roomId: room?.id || null,
              periodId: period.id,
              dayOfWeek: period.dayOfWeek,
            });

            classBusy.add(
              `${requirement.classId}:${period.dayOfWeek}:${period.id}`,
            );
            teacherBusy.add(
              `${teacher.id}:${period.dayOfWeek}:${period.id}`,
            );
            if (room) {
              roomBusy.add(`${room.id}:${period.dayOfWeek}:${period.id}`);
            }
            subjectDays.add(
              `${requirement.classId}:${requirement.subjectId}:${period.dayOfWeek}`,
            );
            teacherLoads.set(
              teacher.id,
              (teacherLoads.get(teacher.id) || 0) + 1,
            );

            remaining--;
            placed = true;
            break;
          }

          if (placed) break;
        }

        if (!placed) {
          unscheduled.push({
            className: requirement.className,
            subjectName: requirement.subjectName,
            remaining,
            reason:
              "No free period with a qualified teacher and suitable available room. Check teacher-subject assignments, rooms, room capacity and period availability.",
          });
          break;
        }
      }
    }

    const created = await prisma.timetable.create({
      data: {
        schoolId: sid,
        name: parsed.data.name,
        weekStart,
        status: "DRAFT",
        generatedAt: new Date(),
        slots: {
          create: planned.map(({ timetableId: _timetableId, ...slot }) => slot),
        },
      },
      include: { _count: { select: { slots: true } } },
    });

    return res.status(201).json({
      data: created,
      summary: {
        requiredLessons: requirements.reduce((sum, item) => sum + item.required, 0),
        scheduledLessons: planned.length,
        unscheduled,
        complete: unscheduled.length === 0,
      },
      diagnostics: unscheduled.map((item) =>
        `${item.className} — ${item.subjectName}: ${item.remaining} lesson(s) could not be scheduled. ${item.reason}`
      ),
      message:
        unscheduled.length === 0
          ? "Draft timetable generated. Review it before publishing."
          : "Partial draft generated. Resolve the reported scheduling gaps before publishing.",
    });
  } catch (error) {
    return fail(res, error);
  }
});

// Add a lesson to a draft manually.
router.post("/:id/slots", async (req, res) => {
  try {
    if (!adminOnly(req, res)) return;

    const sid = getSchoolId(req);
    const parsed = slotSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    if (!sid) {
      return res.status(400).json({ error: "A school must be selected" });
    }

    const timetable = await prisma.timetable.findFirst({
      where: { id: req.params.id, schoolId: sid },
    });
    if (!timetable) return res.status(404).json({ error: "Timetable not found" });
    if (timetable.status !== "DRAFT") {
      return res.status(409).json({ error: "Only draft timetables can be edited" });
    }

    const validation = await validateSlot(sid, timetable.id, parsed.data);
    if ("error" in validation) {
      return res.status(409).json(validation);
    }

    const data = await prisma.timetableSlot.create({
      data: {
        ...parsed.data,
        roomId: parsed.data.roomId || null,
        schoolId: sid,
        timetableId: timetable.id,
      },
    });

    return res.status(201).json({ data });
  } catch (error) {
    return fail(res, error);
  }
});

// Update a slot in a draft.
router.patch("/:id/slots/:slotId", async (req, res) => {
  try {
    if (!adminOnly(req, res)) return;

    const sid = getSchoolId(req);
    const parsed = slotSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.flatten() });
    }
    if (!sid) {
      return res.status(400).json({ error: "A school must be selected" });
    }

    const timetable = await prisma.timetable.findFirst({
      where: { id: req.params.id, schoolId: sid },
    });
    if (!timetable) return res.status(404).json({ error: "Timetable not found" });
    if (timetable.status !== "DRAFT") {
      return res.status(409).json({ error: "Only draft timetables can be edited" });
    }

    const existing = await prisma.timetableSlot.findFirst({
      where: {
        id: req.params.slotId,
        timetableId: timetable.id,
        schoolId: sid,
      },
    });
    if (!existing) return res.status(404).json({ error: "Timetable slot not found" });

    const merged = slotSchema.parse({
      classId: parsed.data.classId ?? existing.classId,
      subjectId: parsed.data.subjectId ?? existing.subjectId,
      teacherId: parsed.data.teacherId ?? existing.teacherId,
      roomId: parsed.data.roomId === undefined ? existing.roomId : parsed.data.roomId,
      periodId: parsed.data.periodId ?? existing.periodId,
      dayOfWeek: parsed.data.dayOfWeek ?? existing.dayOfWeek,
    });

    const validation = await validateSlot(
      sid,
      timetable.id,
      merged,
      existing.id,
    );
    if ("error" in validation) {
      return res.status(409).json(validation);
    }

    const data = await prisma.timetableSlot.update({
      where: { id: existing.id },
      data: { ...merged, roomId: merged.roomId || null },
    });

    return res.json({ data });
  } catch (error) {
    return fail(res, error);
  }
});

// Remove a slot from a draft.
router.delete("/:id/slots/:slotId", async (req, res) => {
  try {
    if (!adminOnly(req, res)) return;

    const sid = getSchoolId(req);
    if (!sid) {
      return res.status(400).json({ error: "A school must be selected" });
    }

    const timetable = await prisma.timetable.findFirst({
      where: { id: req.params.id, schoolId: sid },
    });
    if (!timetable) return res.status(404).json({ error: "Timetable not found" });
    if (timetable.status !== "DRAFT") {
      return res.status(409).json({ error: "Only draft timetables can be edited" });
    }

    const slot = await prisma.timetableSlot.findFirst({
      where: {
        id: req.params.slotId,
        timetableId: timetable.id,
        schoolId: sid,
      },
    });
    if (!slot) return res.status(404).json({ error: "Timetable slot not found" });

    await prisma.timetableSlot.delete({ where: { id: slot.id } });
    return res.status(204).end();
  } catch (error) {
    return fail(res, error);
  }
});


 // Publish a draft safely, reconciling an existing published timetable for the same week.
router.post("/:id/publish", async (req, res) => {
  try {
    if (!adminOnly(req, res)) return;

    const sid = getSchoolId(req);
    if (!sid) {
      return res.status(400).json({ error: "A school must be selected" });
    }

    const timetable = await prisma.timetable.findFirst({
      where: { id: String(req.params.id), schoolId: sid },
      include: { slots: true },
    });

    if (!timetable) {
      return res.status(404).json({ error: "Timetable not found" });
    }
    if (timetable.status !== "DRAFT") {
      return res.status(409).json({
        error: "Only a draft timetable can be published",
      });
    }
    if (!timetable.slots.length) {
      return res.status(400).json({
        error: "Cannot publish an empty timetable",
      });
    }

    const requirements = await prisma.subjectRequirement.findMany({
      where: { schoolId: sid },
    });

    const selectedClassIds = [
      ...new Set(timetable.slots.map((slot) => slot.classId)),
    ];

    const selectedRequirements = requirements.filter((item) =>
      selectedClassIds.includes(item.classId),
    );

    const counts = new Map<string, number>();
    for (const slot of timetable.slots) {
      const key = `${slot.classId}:${slot.subjectId}`;
      counts.set(key, (counts.get(key) || 0) + 1);
    }

    const missing = selectedRequirements
      .filter(
        (item) =>
          (counts.get(`${item.classId}:${item.subjectId}`) || 0) <
          item.periodsPerWeek,
      )
      .map((item) => ({
        classId: item.classId,
        subjectId: item.subjectId,
        required: item.periodsPerWeek,
        scheduled: counts.get(`${item.classId}:${item.subjectId}`) || 0,
      }));

    if (missing.length) {
      return res.status(409).json({
        error: "Timetable does not satisfy all subject requirements",
        missing,
      });
    }

    const weekStart = mondayOf(timetable.weekStart);
    const weekEnd = new Date(weekStart);
    weekEnd.setUTCDate(weekEnd.getUTCDate() + 7);

    const publishedTimetables = await prisma.timetable.findMany({
      where: {
        schoolId: sid,
        status: "PUBLISHED",
        weekStart: { gte: weekStart, lt: weekEnd },
      },
      include: { slots: true },
    });

    if (publishedTimetables.length > 1) {
      return res.status(409).json({
        error: "Multiple published timetables exist for this week. Resolve this before publishing a revision.",
        timetableIds: publishedTimetables.map((item) => item.id),
      });
    }

    const previous = publishedTimetables[0] ?? null;

    const periodIds = [
      ...new Set(timetable.slots.map((slot) => slot.periodId)),
    ];

    const periods = await prisma.period.findMany({
      where: { schoolId: sid, id: { in: periodIds } },
    });
    const periodById = new Map(periods.map((period) => [period.id, period]));

    if (periods.length !== periodIds.length) {
      return res.status(409).json({
        error: "One or more timetable periods are missing from this school",
      });
    }

    const planned = timetable.slots.map((slot) => {
      const period = periodById.get(slot.periodId)!;
      const date = new Date(weekStart);
      date.setUTCDate(date.getUTCDate() + slot.dayOfWeek - 1);
      return { slot, period, date };
    });

    for (const item of planned) {
      if (
        item.slot.dayOfWeek < 1 ||
        item.slot.dayOfWeek > 7 ||
        item.period.dayOfWeek !== item.slot.dayOfWeek
      ) {
        return res.status(409).json({
          error: "A timetable slot has an invalid weekday or period",
          slotId: item.slot.id,
        });
      }
    }

    const existingLessons = await prisma.lesson.findMany({
      where: {
        schoolId: sid,
        date: { gte: weekStart, lt: weekEnd },
        status: { not: "CANCELLED" },
      },
      include: {
        period: true,
        attendance: true,
        substitutions: true,
      },
    });

    // Identify lessons created from the timetable currently published for this week.
    // These lessons are eligible for reconciliation; unrelated lessons still block conflicts.
    const existingIds = existingLessons.map((lesson) => lesson.id);

    const creationEvents = existingIds.length
      ? await prisma.lessonEvent.findMany({
          where: {
            schoolId: sid,
            lessonId: { in: existingIds },
            eventType: "CREATED_FROM_PUBLISHED_TIMETABLE",
          },
        })
      : [];

    const oldLessonIdBySlotId = new Map<string, string>();

    if (previous) {
      for (const event of creationEvents) {
        const details = event.details as {
          timetableId?: unknown;
          timetableSlotId?: unknown;
        } | null;

        if (
          details?.timetableId === previous.id &&
          typeof details.timetableSlotId === "string"
        ) {
          oldLessonIdBySlotId.set(details.timetableSlotId, event.lessonId);
        }
      }
    }

    const existingById = new Map(
      existingLessons.map((lesson) => [lesson.id, lesson]),
    );

    const oldSlots = previous?.slots ?? [];

    const slotKey = (slot: {
      classId: string;
      dayOfWeek: number;
      periodId: string;
    }) => `${slot.classId}:${slot.dayOfWeek}:${slot.periodId}`;

    const oldSlotByKey = new Map(
      oldSlots.map((slot) => [slotKey(slot), slot]),
    );

    const plannedByKey = new Map(
      planned.map((item) => [slotKey(item.slot), item]),
    );

    const managedLessonIds = new Set<string>();
    for (const lessonId of oldLessonIdBySlotId.values()) {
      if (existingById.has(lessonId)) managedLessonIds.add(lessonId);
    }

    // Check proposed slots against each other for overlapping class, teacher, or room use.
    const conflicts: Array<{
      slotId: string;
      lessonId?: string;
      reason: string;
    }> = [];

    for (let i = 0; i < planned.length; i++) {
      const a = planned[i];
      const dateA = a.date.toISOString().slice(0, 10);

      for (let j = i + 1; j < planned.length; j++) {
        const b = planned[j];
        if (b.date.toISOString().slice(0, 10) !== dateA) continue;

        const overlap =
          a.period.startTime < b.period.endTime &&
          a.period.endTime > b.period.startTime;

        if (!overlap) continue;

        let reason = "";
        if (a.slot.classId === b.slot.classId) {
          reason = "Class has overlapping timetable slots";
        } else if (a.slot.teacherId === b.slot.teacherId) {
          reason = "Teacher has overlapping timetable slots";
        } else if (
          a.slot.roomId &&
          a.slot.roomId === b.slot.roomId
        ) {
          reason = "Room has overlapping timetable slots";
        }

        if (reason) {
          conflicts.push({ slotId: b.slot.id, reason });
        }
      }
    }

    // Check unrelated lessons. Lessons generated by the current published timetable
    // are excluded because this publish operation will reconcile them.
    for (const item of planned) {
      const dateKey = item.date.toISOString().slice(0, 10);

      for (const existing of existingLessons) {
        if (managedLessonIds.has(existing.id)) continue;
        if (existing.date.toISOString().slice(0, 10) !== dateKey) continue;

        const overlap =
          existing.period.startTime < item.period.endTime &&
          existing.period.endTime > item.period.startTime;

        if (!overlap) continue;

        let reason = "";
        if (existing.classId === item.slot.classId) {
          reason = "Class already has a lesson at this time";
        } else if (existing.teacherId === item.slot.teacherId) {
          reason = "Teacher already has a lesson at this time";
        } else if (
          item.slot.roomId &&
          existing.roomId === item.slot.roomId
        ) {
          reason = "Room is already booked at this time";
        }

        if (reason) {
          conflicts.push({
            slotId: item.slot.id,
            lessonId: existing.id,
            reason,
          });
        }
      }
    }

    if (conflicts.length) {
      return res.status(409).json({
        error: "Cannot publish: timetable conflicts were found. Review them before trying again.",
        conflicts: conflicts.slice(0, 30),
      });
    }

    // Plan all changes before starting the transaction.
    const updates: Array<{
      lessonId: string;
      data: {
        classId: string;
        subjectId: string;
        teacherId: string;
        roomId: string | null;
        periodId: string;
        date: Date;
      };
      oldData: Record<string, unknown>;
    }> = [];

    const cancellations: Array<{
      lessonId: string;
      oldData: Record<string, unknown>;
    }> = [];

    const creates: typeof planned = [];

    for (const item of planned) {
      const oldSlot = oldSlotByKey.get(slotKey(item.slot));
      const oldLessonId = oldSlot
        ? oldLessonIdBySlotId.get(oldSlot.id)
        : undefined;
      const oldLesson = oldLessonId
        ? existingById.get(oldLessonId)
        : undefined;

      if (!oldSlot || !oldLesson) {
        creates.push(item);
        continue;
      }

      // If the timetable slot itself is unchanged, preserve the lesson exactly,
      // including completed status and any approved substitution.
      const slotUnchanged =
        oldSlot.classId === item.slot.classId &&
        oldSlot.subjectId === item.slot.subjectId &&
        oldSlot.teacherId === item.slot.teacherId &&
        oldSlot.roomId === item.slot.roomId &&
        oldSlot.periodId === item.slot.periodId &&
        oldSlot.dayOfWeek === item.slot.dayOfWeek;

      if (slotUnchanged) continue;

      if (
        oldLesson.status !== "SCHEDULED" ||
        oldLesson.attendance.length > 0 ||
        oldLesson.substitutions.length > 0
      ) {
        return res.status(409).json({
          error: "This revision would change a lesson that has started, has attendance, or has substitution records. That lesson must remain unchanged.",
          lessonId: oldLesson.id,
          status: oldLesson.status,
        });
      }

      updates.push({
        lessonId: oldLesson.id,
        data: {
          classId: item.slot.classId,
          subjectId: item.slot.subjectId,
          teacherId: item.slot.teacherId,
          roomId: item.slot.roomId || null,
          periodId: item.slot.periodId,
          date: item.date,
        },
        oldData: {
          classId: oldLesson.classId,
          subjectId: oldLesson.subjectId,
          teacherId: oldLesson.teacherId,
          roomId: oldLesson.roomId,
          periodId: oldLesson.periodId,
          date: oldLesson.date.toISOString(),
        },
      });
    }

    // Cancel removed lessons only if they are untouched future schedule entries.
    for (const oldSlot of oldSlots) {
      if (plannedByKey.has(slotKey(oldSlot))) continue;

      const lessonId = oldLessonIdBySlotId.get(oldSlot.id);
      const lesson = lessonId ? existingById.get(lessonId) : undefined;
      if (!lesson) continue;

      if (
        lesson.status !== "SCHEDULED" ||
        lesson.attendance.length > 0 ||
        lesson.substitutions.length > 0
      ) {
        return res.status(409).json({
          error: "This revision would remove a lesson that has started, has attendance, or has substitution records. That lesson must remain in the timetable.",
          lessonId: lesson.id,
          status: lesson.status,
        });
      }

      cancellations.push({
        lessonId: lesson.id,
        oldData: {
          classId: lesson.classId,
          subjectId: lesson.subjectId,
          teacherId: lesson.teacherId,
          roomId: lesson.roomId,
          periodId: lesson.periodId,
          date: lesson.date.toISOString(),
        },
      });
    }

    const actorId = (req as AuthRequest).auth!.id;

    const result = await prisma.$transaction(async (tx) => {
      let lessonsUpdated = 0;
      let lessonsCancelled = 0;
      let lessonsCreated = 0;

      for (const item of updates) {
        await tx.lesson.update({
          where: { id: item.lessonId },
          data: item.data,
        });

        await tx.lessonEvent.create({
          data: {
            schoolId: sid,
            lessonId: item.lessonId,
            eventType: "TIMETABLE_REVISION_UPDATED",
            actorId,
            details: {
              timetableId: timetable.id,
              previousTimetableId: previous?.id ?? null,
              old: JSON.parse(JSON.stringify(item.oldData)),
              new: {
                ...item.data,
                date: item.data.date.toISOString(),
              },
            },
          },
        });

        lessonsUpdated++;
      }

      for (const item of cancellations) {
        await tx.lesson.update({
          where: { id: item.lessonId },
          data: { status: "CANCELLED" },
        });

        await tx.lessonEvent.create({
          data: {
            schoolId: sid,
            lessonId: item.lessonId,
            eventType: "TIMETABLE_REVISION_REMOVED",
            actorId,
            details: {
              timetableId: timetable.id,
              previousTimetableId: previous?.id ?? null,
              old: JSON.parse(JSON.stringify(item.oldData)),
            },
          },
        });

        lessonsCancelled++;
      }

      // Batch-create lessons, then batch-create their history events.
      // Match returned lesson IDs by their unique class/period/date combination.
      const createdLessons = creates.length > 0
        ? await tx.lesson.createManyAndReturn({
            data: creates.map((item) => ({
              schoolId: sid,
              classId: item.slot.classId,
              subjectId: item.slot.subjectId,
              teacherId: item.slot.teacherId,
              roomId: item.slot.roomId,
              periodId: item.slot.periodId,
              date: item.date,
              status: "SCHEDULED",
            })),
            select: {
              id: true,
              classId: true,
              periodId: true,
              date: true,
            },
          })
        : [];

      const createdLessonByKey = new Map(
        createdLessons.map((lesson) => [
          `${lesson.classId}|${lesson.periodId}|${lesson.date.toISOString()}`,
          lesson,
        ])
      );

      const creationEvents = creates.map((item) => {
        const key = `${item.slot.classId}|${item.slot.periodId}|${item.date.toISOString()}`;
        const lesson = createdLessonByKey.get(key);

        if (!lesson) {
          throw new Error(`Could not match a newly created lesson to its timetable slot: ${key}`);
        }

        return {
          schoolId: sid,
          lessonId: lesson.id,
          eventType: "CREATED_FROM_PUBLISHED_TIMETABLE",
          actorId,
          details: {
            timetableId: timetable.id,
            timetableSlotId: item.slot.id,
          },
        };
      });

      if (creationEvents.length > 0) {
        await tx.lessonEvent.createMany({
          data: creationEvents,
        });
      }

      lessonsCreated = createdLessons.length;

      const updatedTimetable = await tx.timetable.update({
        where: { id: timetable.id },
        data: { status: "PUBLISHED", publishedAt: new Date() },
      });

      if (previous) {
        await tx.timetable.update({
          where: { id: previous.id },
          data: { status: "ARCHIVED" },
        });
      }

      return {
        timetable: updatedTimetable,
        lessonsCreated,
        lessonsUpdated,
        lessonsCancelled,
      };
    }, {
      maxWait: 10000,
      timeout: 30000,
    });

    return res.json({
      data: result.timetable,
      lessonsCreated: result.lessonsCreated,
      lessonsUpdated: result.lessonsUpdated,
      lessonsCancelled: result.lessonsCancelled,
      message: `Timetable published successfully. Created ${result.lessonsCreated}, updated ${result.lessonsUpdated}, and cancelled ${result.lessonsCancelled} lessons.`,
    });
  } catch (error) {
    return fail(res, error);
  }
});

// Archive a draft or published timetable.
router.post("/:id/archive", async (req, res) => {
  try {
    if (!adminOnly(req, res)) return;

    const sid = getSchoolId(req);
    if (!sid) {
      return res.status(400).json({ error: "A school must be selected" });
    }

    const timetable = await prisma.timetable.findFirst({
      where: { id: req.params.id, schoolId: sid },
    });
    if (!timetable) return res.status(404).json({ error: "Timetable not found" });

    const data = await prisma.timetable.update({
      where: { id: timetable.id },
      data: { status: "ARCHIVED" },
    });

    return res.json({ data });
  } catch (error) {
    return fail(res, error);
  }
});

export default router;




