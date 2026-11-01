# Nagari Timetable API source bundle

This is the backend project source. It does not modify the existing Nagari website or the Android app.

## Install into the existing backend folder
Copy/replace the files and folders in this bundle into:
`C:\Users\1234\nagari-timetable-api`

Do not replace your real `.env` with `.env.example`. Keep your actual Neon `DATABASE_URL`, `JWT_SECRET`, and `BOOTSTRAP_KEY` in `.env`.

## Commands (after copying)
```powershell
npm install
npx prisma migrate dev --name nagari_core
npx prisma generate
npm run dev
```

## First school admin
Set a long random `BOOTSTRAP_KEY` in `.env`. Call `POST /api/auth/bootstrap` once with header `x-bootstrap-key: YOUR_BOOTSTRAP_KEY` and JSON:
```json
{
  "schoolName": "Your School",
  "name": "School Administrator",
  "email": "admin@example.com",
  "password": "use-a-long-unique-password"
}
```
Then use `POST /api/auth/login` with email/password. Use the returned bearer token in the `Authorization: Bearer TOKEN` header for protected endpoints.

## Main routes
- `POST /api/auth/bootstrap` (protected by bootstrap key; use once)
- `POST /api/auth/login`
- `GET /api/me`
- `GET, POST /api/schools` (platform admin can create schools)
- `GET, POST /api/teachers`
- `GET, POST /api/classes`
- `GET, POST /api/subjects`
- `GET, POST /api/rooms`
- `GET, POST /api/periods`
- `GET, POST /api/lessons`
- `PATCH /api/lessons/:id/status`
- `POST, GET /api/lessons/:id/attendance`
- `GET /api/lessons/:id/history`
- `POST /api/lessons/:id/substitutions`
- `GET /api/substitutions`
- `PATCH /api/substitutions/:id/decision`

For platform administrators, supply `?schoolId=...` on school-scoped routes. The initial API is a development foundation; configure HTTPS, rate limiting, audit/security review, and production hosting before real school data or public use. The API must be hosted on the internet before unrelated phones can sync over mobile data.
