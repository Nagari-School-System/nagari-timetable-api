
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

    const subjects = await prisma.subject.findMany({
      where: { schoolId },
      orderBy: { name: "asc" },
    });

    res.json({ data: subjects });
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid subject details",
        details: parsed.error.flatten(),
      });
      return;
    }

    const subject = await prisma.subject.create({
      data: parsed.data,
    });

    res.status(201).json({ data: subject });
  } catch (error) {
    next(error);
  }
});

router.patch("/:id", async (req, res, next) => {
  try {
    const parsed = schema.pick({ name: true }).partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid subject details" });
      return;
    }

    const subject = await prisma.subject.update({
      where: { id: req.params.id as string },
      data: parsed.data,
    });

    res.json({ data: subject });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    await prisma.subject.delete({
      where: { id: req.params.id as string },
    });

    res.json({ message: "Subject deleted" });
  } catch (error) {
    next(error);
  }
});

export default router;
