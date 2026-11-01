
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";

const router = Router();

const schoolSchema = z.object({
  name: z.string().trim().min(2).max(150),
});

router.get("/", async (_req, res, next) => {
  try {
    const schools = await prisma.school.findMany({
      orderBy: { createdAt: "desc" },
    });
    res.json({ data: schools });
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const parsed = schoolSchema.safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid school details",
        details: parsed.error.flatten(),
      });
      return;
    }

    const school = await prisma.school.create({
      data: { name: parsed.data.name },
    });

    res.status(201).json({ data: school });
  } catch (error) {
    next(error);
  }
});

router.get("/:schoolId", async (req, res, next) => {
  try {
    const school = await prisma.school.findUnique({
      where: { id: req.params.schoolId as string },
      include: {
        teachers: true,
        classes: true,
        subjects: true,
        rooms: true,
      },
    });

    if (!school) {
      res.status(404).json({ error: "School not found" });
      return;
    }

    res.json({ data: school });
  } catch (error) {
    next(error);
  }
});

router.patch("/:schoolId", async (req, res, next) => {
  try {
    const parsed = schoolSchema.safeParse(req.body);

    if (!parsed.success) {
      res.status(400).json({ error: "A valid school name is required" });
      return;
    }

    const school = await prisma.school.update({
      where: { id: req.params.schoolId as string },
      data: { name: parsed.data.name },
    });

    res.json({ data: school });
  } catch (error) {
    next(error);
  }
});

export default router;
