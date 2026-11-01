
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";

const router = Router();

const teacherSchema = z.object({
  schoolId: z.string().min(1),
  name: z.string().trim().min(2).max(150),
  email: z.string().email().optional().or(z.literal("")),
});

router.get("/", async (req, res, next) => {
  try {
    const schoolId = String(req.query.schoolId || "");
    if (!schoolId) {
      res.status(400).json({ error: "schoolId is required" });
      return;
    }

    const teachers = await prisma.teacher.findMany({
      where: { schoolId },
      orderBy: { name: "asc" },
    });

    res.json({ data: teachers });
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const parsed = teacherSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid teacher details",
        details: parsed.error.flatten(),
      });
      return;
    }

    const teacher = await prisma.teacher.create({
      data: {
        schoolId: parsed.data.schoolId,
        name: parsed.data.name,
        email: parsed.data.email || null,
      },
    });

    res.status(201).json({ data: teacher });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    await prisma.teacher.delete({ where: { id: req.params.id as string } });
    res.json({ message: "Teacher deleted" });
  } catch (error) {
    next(error);
  }
});

export default router;
