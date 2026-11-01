
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";

const router = Router();

const schema = z.object({
  schoolId: z.string().min(1),
  name: z.string().trim().min(1).max(100),
});

router.get("/", async (req, res, next) => {
  try {
    const schoolId = String(req.query.schoolId || "");
    if (!schoolId) {
      res.status(400).json({ error: "schoolId is required" });
      return;
    }

    const classes = await prisma.schoolClass.findMany({
      where: { schoolId },
      orderBy: { name: "asc" },
    });

    res.json({ data: classes });
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid class details",
        details: parsed.error.flatten(),
      });
      return;
    }

    const schoolClass = await prisma.schoolClass.create({
      data: parsed.data,
    });

    res.status(201).json({ data: schoolClass });
  } catch (error) {
    next(error);
  }
});

router.patch("/:id", async (req, res, next) => {
  try {
    const parsed = schema.pick({ name: true }).partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid class details" });
      return;
    }

    const schoolClass = await prisma.schoolClass.update({
      where: { id: req.params.id as string },
      data: parsed.data,
    });

    res.json({ data: schoolClass });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    await prisma.schoolClass.delete({
      where: { id: req.params.id as string },
    });

    res.json({ message: "Class deleted" });
  } catch (error) {
    next(error);
  }
});

export default router;
