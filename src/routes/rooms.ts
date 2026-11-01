
import { Router } from "express";
import { z } from "zod";
import { prisma } from "../db";

const router = Router();

const schema = z.object({
  schoolId: z.string().min(1),
  name: z.string().trim().min(1).max(100),
  capacity: z.number().int().positive().optional().nullable(),
});

router.get("/", async (req, res, next) => {
  try {
    const schoolId = String(req.query.schoolId || "");
    if (!schoolId) {
      res.status(400).json({ error: "schoolId is required" });
      return;
    }

    const rooms = await prisma.room.findMany({
      where: { schoolId },
      orderBy: { name: "asc" },
    });

    res.json({ data: rooms });
  } catch (error) {
    next(error);
  }
});

router.post("/", async (req, res, next) => {
  try {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid room details",
        details: parsed.error.flatten(),
      });
      return;
    }

    const room = await prisma.room.create({
      data: parsed.data,
    });

    res.status(201).json({ data: room });
  } catch (error) {
    next(error);
  }
});

router.patch("/:id", async (req, res, next) => {
  try {
    const parsed = schema.omit({ schoolId: true }).partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid room details" });
      return;
    }

    const room = await prisma.room.update({
      where: { id: req.params.id as string },
      data: parsed.data,
    });

    res.json({ data: room });
  } catch (error) {
    next(error);
  }
});

router.delete("/:id", async (req, res, next) => {
  try {
    await prisma.room.delete({ where: { id: req.params.id as string } });
    res.json({ message: "Room deleted" });
  } catch (error) {
    next(error);
  }
});

export default router;
