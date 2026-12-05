const express = require("express");
// const nodemailer = require("nodemailer");
// const path = require("path");
const mongoose = require("mongoose");

// const getUploadMeta = require("../controllers/getUploadMeta");

const bcrypt = require("bcrypt");
const { User, validateLog, validateReg } = require("../models/User");
const auth = require("../middlewares/authRoutes");
const {
  getUploadUri,
  fullUserSelector,
  createDir,
  userSelector,
  // checkUserSub,
  getFullName,
  syncUserStreak,
  logUserActivityDay,
} = require("../controllers/helpers");
const { AppInfo } = require("../models/AppInfo");
const WalletTransaction = require("../models/WalletTransaction");
// const walletService = require("../controllers/walletService");
const expoNotifications = require("../controllers/expoNotifications");
const { School } = require("../models/School");

const router = express.Router();

function generateReferralToken(username) {
  if (!username) return "";

  const clean = username.toLowerCase().replace(/[^a-z0-9]/g, "");

  // first 4 chars from username
  const base = clean.slice(0, 4);

  // simple numeric signature from username length + char codes
  let sum = 0;
  for (let char of clean) {
    sum += char.charCodeAt(0);
  }

  const suffix = (sum % 10000).toString().padStart(4, "0");

  return (base + suffix).slice(0, 8);
}

// const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const path = require("path");
const ejs = require("ejs");

// ── adjust these imports to match your project structure ──────────────────────
// const transporter = require("../controllers/mailer"); // your configured nodemailer transporter
const {
  uploadSingle,
  acceptBase64Image,
  processAndUpload,
  removeReplacedMedia,
  discardUploads,
} = require("../middlewares/mediaStorage");
const { sendMail } = require("../controllers/mailer");
const { Quiz } = require("../models/Quiz");
// ─────────────────────────────────────────────────────────────────────────────

// In-memory OTP store — swap for Redis or a DB table in production
// Shape: { [email]: { otp: string, expiresAt: number, attempts: number } }
const otpStore = new Map();

const OTP_EXPIRY_MS = 60 * 60 * 1000; // 60 minutes
const MAX_ATTEMPTS = 5;
// const GURU_SCHOOL_ID = "699f5bc18a97f685879ab32a";
const GURU_SCHOOL_ID = "6a078a1db815f789b602f3cd"; // <- PRODUCTION GURU SCHOOL

// ── helpers ───────────────────────────────────────────────────────────────────

/** Generate a cryptographically secure 6-digit OTP */
const generateOTP = () => String(crypto.randomInt(100000, 999999));

/** Render the EJS email template to an HTML string */
const renderEmailTemplate = (templateName, data) =>
  ejs.renderFile(path.join(__dirname, "../views", `${templateName}.ejs`), data);

// ── STEP 1 — Send OTP ─────────────────────────────────────────────────────────
// POST /users/password/reset
// Body: { step: "request", email: string }
//
// STEP 2 — Verify OTP ─────────────────────────────────────────────────────────
// Body: { step: "verify", email: string, otp: string }
//
// STEP 3 — Set new password ───────────────────────────────────────────────────
// Body: { step: "reset", email: string, otp: string, newPassword: string }

router.post("/password/reset", async (req, res) => {
  const { step } = req.body;

  switch (step) {
    // ── STEP 1: Request OTP ──────────────────────────────────────────────────
    case "request": {
      const { email } = req.body;

      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res
          .status(400)
          .json({ error: "Please provide a valid email address." });
      }

      // Silently succeed for unknown emails (security: don't leak user existence)
      const user = await User.findOne({ email: email.toLowerCase() }).catch(
        () => null,
      );
      if (!user) {
        return res.status(200).json({
          message: "If that email is registered, a code is on its way.",
        });
      }

      // Rate-limit: if an unexpired OTP already exists, don't spam
      const existing = otpStore.get(email.toLowerCase());
      if (existing && existing.expiresAt > Date.now()) {
        const waitSeconds = Math.ceil((existing.expiresAt - Date.now()) / 1000);
        // Allow resend only after 60 s
        if (waitSeconds > OTP_EXPIRY_MS / 1000 - 60) {
          return res.status(429).json({
            error: `Please wait ${60 - (OTP_EXPIRY_MS / 1000 - waitSeconds)}s before requesting another code.`,
          });
        }
      }

      const otp = generateOTP();
      otpStore.set(email.toLowerCase(), {
        otp,
        expiresAt: Date.now() + OTP_EXPIRY_MS,
        attempts: 0,
      });

      try {
        const html = await renderEmailTemplate("password_reset", {
          userName: user.firstName || user.username || "Student",
          otp,
          expiryMinutes: 60,
          appName: "Guru EduTech", // ← change to your app name
          supportEmail: process.env.MAIL_FROM, // ← change
          year: new Date().getFullYear(),
        });

        await sendMail({
          to: email,
          subject: "Your password reset code",
          html,
        });

        return res.status(200).json({
          message: "Verification code sent. Check your inbox!",
        });
      } catch (err) {
        console.error("Mailer error:", err);
        otpStore.delete(email.toLowerCase());
        return res
          .status(500)
          .json({ error: "Failed to send email. Please try again." });
      }
    }

    // ── STEP 2: Verify OTP ───────────────────────────────────────────────────
    case "verify": {
      const { email, otp } = req.body;

      if (!email || !otp) {
        return res.status(400).json({ error: "Email and code are required." });
      }

      const record = otpStore.get(email.toLowerCase());

      if (!record) {
        return res.status(400).json({
          error: "No active reset request. Please request a new code.",
        });
      }

      if (Date.now() > record.expiresAt) {
        otpStore.delete(email.toLowerCase());
        return res
          .status(400)
          .json({ error: "Code has expired. Please request a new one." });
      }

      record.attempts += 1;

      if (record.attempts > MAX_ATTEMPTS) {
        otpStore.delete(email.toLowerCase());
        return res.status(429).json({
          error: "Too many incorrect attempts. Please request a new code.",
        });
      }

      if (record.otp !== String(otp).trim()) {
        const remaining = MAX_ATTEMPTS - record.attempts;
        return res.status(400).json({
          error: `Incorrect code. ${remaining} attempt${remaining !== 1 ? "s" : ""} remaining.`,
        });
      }

      // Mark OTP as verified (keeps it alive for the reset step)
      record.verified = true;

      return res.status(200).json({ message: "Code verified successfully." });
    }

    // ── STEP 3: Reset Password ───────────────────────────────────────────────
    case "reset": {
      const { email, otp, newPassword } = req.body;

      if (!email || !otp || !newPassword) {
        return res.status(400).json({ error: "All fields are required." });
      }

      if (newPassword.length < 8) {
        return res
          .status(400)
          .json({ error: "Password must be at least 8 characters." });
      }

      const record = otpStore.get(email.toLowerCase());

      if (!record || !record.verified) {
        return res.status(400).json({
          error: "Please verify your code before resetting your password.",
        });
      }

      if (Date.now() > record.expiresAt) {
        otpStore.delete(email.toLowerCase());
        return res
          .status(400)
          .json({ error: "Session expired. Please start over." });
      }

      if (record.otp !== String(otp).trim()) {
        return res
          .status(400)
          .json({ error: "Invalid code. Please start over." });
      }

      try {
        const hashedPassword = await bcrypt.hash(newPassword, 12);

        // Update password — adjust field name to match your schema
        await User.findOneAndUpdate(
          { email: email.toLowerCase() },
          { password: hashedPassword },
          { new: true },
        );

        // Invalidate OTP immediately after use
        otpStore.delete(email.toLowerCase());

        return res
          .status(200)
          .json({ message: "Password reset successfully." });
      } catch (err) {
        console.error("Password reset error:", err);
        return res
          .status(500)
          .json({ error: "Something went wrong. Please try again." });
      }
    }

    default:
      return res
        .status(400)
        .json({ error: "Invalid step. Expected: request | verify | reset" });
  }
});

// ── EMAIL VERIFICATION ROUTES ─────────────────────────────────────────────────
// Mount these inside your existing users router (alongside /password/reset)
//
// POST /users/email/send-otp    — sends a 6-digit OTP to the given email
// POST /users/email/verify-otp  — verifies the OTP and marks email as verified
// ─────────────────────────────────────────────────────────────────────────────

// In-memory OTP store for email verification — swap for Redis/DB in production
// Shape: { [email]: { otp: string, expiresAt: number, attempts: number, userId: string } }
const emailOtpStore = new Map();

const EMAIL_OTP_EXPIRY_MS = 60 * 60 * 1000; // 60 minutes
const EMAIL_OTP_MAX_ATTEMPTS = 5;
const EMAIL_OTP_RESEND_COOLDOWN_MS = 60 * 1000; // 60 seconds

// ── ROUTE 1: Send OTP ─────────────────────────────────────────────────────────
// POST /users/email/send-otp
// Headers: x-auth-token (user must be logged in)
// Body: { email: string }
//
// RTK Query mutation: useSendEmailOtpMutation
// Called with: sendEmailOtp(email)
// ─────────────────────────────────────────────────────────────────────────────
router.post("/email/send-otp", auth, async (req, res) => {
  const userId = req.user.userId;
  const { email } = req.body;

  // ── Validate email format ──────────────────────────────────────────────────
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res
      .status(400)
      .json({ error: "Please provide a valid email address." });
  }

  const normalizedEmail = email.toLowerCase();

  // ── Check if this email is already verified by another account ─────────────
  // const existingUser = await User.findOne({
  //   email: normalizedEmail,
  //   emailVerified: true,
  //   _id: { $ne: userId }, // exclude current user (they may be re-verifying same email)
  // }).catch(() => null);

  // if (existingUser) {
  //   return res.status(409).json({
  //     error: "This email address is already in use by another account.",
  //   });
  // }

  // ── Rate-limit: enforce 60s cooldown between resends ──────────────────────
  const existing = emailOtpStore.get(normalizedEmail);

  if (existing && existing.expiresAt > Date.now()) {
    const ageMs = EMAIL_OTP_EXPIRY_MS - (existing.expiresAt - Date.now());
    const cooldownRemaining = EMAIL_OTP_RESEND_COOLDOWN_MS - ageMs;

    if (cooldownRemaining > 0) {
      const waitSeconds = Math.ceil(cooldownRemaining / 1000);
      return res.status(429).json({
        error: `Please wait ${waitSeconds}s before requesting another code.`,
      });
    }
  }

  // ── Generate and store OTP ─────────────────────────────────────────────────
  const otp = generateOTP(); // reuse the existing helper in this file

  emailOtpStore.set(normalizedEmail, {
    otp,
    expiresAt: Date.now() + EMAIL_OTP_EXPIRY_MS,
    attempts: 0,
    userId, // bind OTP to the requesting user for extra security
  });

  // ── Send email ─────────────────────────────────────────────────────────────
  try {
    const user = await User.findById(userId).select("firstName username");

    const html = await renderEmailTemplate("email_verification", {
      userName: user?.firstName || user?.username || "User",
      otp,
      expiryMinutes: 60,
      appName: "Guru EduTech",
      supportEmail: process.env.MAIL_FROM,
      year: new Date().getFullYear(),
    });

    await sendMail({
      to: email,
      subject: "Verify your email address",
      html,
    });

    return res.status(200).json({
      message: "Verification code sent. Check your inbox!",
    });
  } catch (err) {
    console.error("Email OTP mailer error:", err);
    emailOtpStore.delete(normalizedEmail); // don't leave a phantom record
    return res
      .status(500)
      .json({ error: "Failed to send email. Please try again." });
  }
});

// ── ROUTE 2: Verify OTP ───────────────────────────────────────────────────────
// POST /users/email/verify-otp
// Headers: x-auth-token (user must be logged in)
// Body: { email: string, otp: string }
//
// RTK Query mutation: useVerifyEmailOtpMutation
// Called with: verifyEmailOtp({ email, otp })
// On success: marks user.email = email, user.emailVerified = true in DB
// ─────────────────────────────────────────────────────────────────────────────
router.post("/email/verify-otp", auth, async (req, res) => {
  const userId = req.user.userId;
  const { email, otp } = req.body;

  if (!email || !otp) {
    return res.status(400).json({ error: "Email and code are required." });
  }

  const normalizedEmail = email.toLowerCase();

  // ── Look up OTP record ─────────────────────────────────────────────────────
  const record = emailOtpStore.get(normalizedEmail);

  if (!record) {
    return res.status(400).json({
      error: "No active verification request. Please request a new code.",
    });
  }

  // ── Verify the OTP belongs to this user (prevents cross-user exploitation) ─
  if (record.userId !== userId) {
    return res.status(403).json({
      error: "This code was not issued for your account.",
    });
  }

  // ── Check expiry ───────────────────────────────────────────────────────────
  if (Date.now() > record.expiresAt) {
    emailOtpStore.delete(normalizedEmail);
    return res
      .status(400)
      .json({ error: "Code has expired. Please request a new one." });
  }

  // ── Increment attempt counter ──────────────────────────────────────────────
  record.attempts += 1;

  if (record.attempts > EMAIL_OTP_MAX_ATTEMPTS) {
    emailOtpStore.delete(normalizedEmail);
    return res.status(429).json({
      error: "Too many incorrect attempts. Please request a new code.",
    });
  }

  // ── Compare OTP ────────────────────────────────────────────────────────────
  if (record.otp !== String(otp).trim()) {
    const remaining = EMAIL_OTP_MAX_ATTEMPTS - record.attempts;
    return res.status(400).json({
      error: `Incorrect code. ${remaining} attempt${remaining !== 1 ? "s" : ""} remaining.`,
    });
  }

  // ── OTP is valid: update user's email and mark as verified ─────────────────
  try {
    await User.findByIdAndUpdate(userId, {
      $set: {
        email: normalizedEmail,
        emailVerified: true,
      },
    });

    // Invalidate OTP immediately — single use
    emailOtpStore.delete(normalizedEmail);

    return res.status(200).json({
      message: "Email verified successfully.",
    });
  } catch (err) {
    console.error("Email verification DB error:", err);
    return res
      .status(500)
      .json({ error: "Something went wrong. Please try again." });
  }
});

router.post("/register", async (req, res) => {
  const {
    username,
    contact,
    password,
    accountType,
    token: proToken,
  } = req.body;

  const appInfo = await AppInfo.findOne({ ID: "APP" });

  const { error } = validateReg(req.body);
  if (error) return res.status(400).json(error.details[0].message);

  const isPro = accountType == "professional";

  if (isPro) {
    if (appInfo.PRO_TOKEN !== proToken) {
      return res.status(400).send("Invalid pro token");
    }
  }

  const aUser = await User.findOne({ username });
  if (aUser)
    return res.status(400).json("Username has been used already, Try another");

  const phoneNumber = contact?.startsWith("0") ? contact?.slice(1) : contact;

  const usrContact = await User.findOne({ contact: phoneNumber });
  if (usrContact)
    return res.status(400).json("Phone number registered already, Sign in!");

  const user = new User({
    username,
    contact: phoneNumber,
    accountType,
    password,
  });

  const salt = await bcrypt.genSalt(10);
  const hash = await bcrypt.hash(password, salt);

  user.password = hash;

  const token = user.generateAuthToken();

  let referalToken = generateReferralToken(user.username);
  let checker = await User.findOne({
    _id: { $ne: user._id },
    "rewards.code": referalToken,
  });

  while (Boolean(checker)) {
    referalToken = generateReferralToken(user.username);
    checker = await User.findOne({
      _id: { $ne: user._id },
      "rewards.code": referalToken,
    });
  }

  user.rewards = {
    code: referalToken,
    history: [
      {
        title: "Account Creation",
        point: 50,
        status: "pending",
      },
    ],
    point: 0,
  };

  await user.save();

  const userData = await User.findById(user._id).select(fullUserSelector);

  if (isPro) {
    // change PRO_TOKEN
    const randInt = Math.floor(Math.random() * 10e9);
    await AppInfo.updateOne(
      { ID: "APP" },
      {
        $set: {
          PRO_TOKEN: `mosdan@gurupro${randInt}`,
        },
      },
    );
  }

  res.header("x-auth-token", token).json({ token, user: userData });

  const professionals = await User.find({
    accountType: { $in: ["manager", "professional"] },
  }).select("expoPushToken");

  const tokens = professionals.map((p) => p.expoPushToken);

  await expoNotifications(tokens, {
    title: `New ${accountType} registered`,
    message: `${username} has just created an account`,
    data: {},
  });
});

router.post("/login", async (req, res) => {
  const { username, password } = req.body;

  const { error } = validateLog(req.body);
  if (error) return res.status(400).json(error.details[0].message);

  // Normalize contact input to strip country/trunk prefix, leaving 10-digit local number
  // Handles: +2348012345678 → 8012345678 | 08012345678 → 8012345678 | 8012345678 → 8012345678
  const normalizeContact = (input) => {
    const digits = input.replace(/\D/g, ""); // strip all non-digits
    if (digits.startsWith("234") && digits.length > 10) return digits.slice(3); // +234 or 234 prefix
    if (digits.startsWith("0") && digits.length === 11) return digits.slice(1); // 0XX trunk prefix
    return digits; // already local format
  };

  const normalizedContact = normalizeContact(username);
  const isContact = /^\d+$/.test(username.replace(/\D/g, "")); // true if input is numeric-ish

  const user = await User.findOne().or([
    { username: username.toLowerCase() },
    ...(isContact ? [{ contact: normalizedContact }] : []),
  ]);

  if (!user) return res.status(400).json("Invalid profile account");

  const passValid = await bcrypt.compare(password, user.password);
  if (!passValid) return res.status(400).json("Invalid profile details");

  const token = user.generateAuthToken();
  const userData = await User.findById(user._id).select(fullUserSelector);

  res.header("x-auth-token", token).json({ token, user: userData });
});

router.get("/user", auth, async (req, res) => {
  const userId = req.user.userId;

  await syncUserStreak(userId);
  const userData = await User.findById(userId).select(fullUserSelector);

  if (!userData)
    return res.status(422).json("User data not found. Please sign in again");

  const today = new Date();
  const expiryDate = new Date(userData?.subscription?.expiry);

  if (expiryDate < today && userData?.subscription?.isActive) {
    userData.subscription.isActive = false;
    await userData.save();
  }

  if (expiryDate >= today && !userData?.subscription?.isActive) {
    userData.subscription.isActive = true;
    await userData.save();
  }

  if (userData.invites?.length) {
    const now = new Date();
    const hadExpired = userData.invites.some((inv) => inv.expiresAt < now);
    if (hadExpired) {
      userData.invites = userData.invites.filter((inv) => inv.expiresAt >= now);
      await userData.save();
    }
  }

  // ── Midnight-based quota reset ──────────────────────────────────────────
  // Reset if last_update was on a DIFFERENT calendar day (not rolling 24h)
  const quota = userData.quota;

  if (quota?.last_update) {
    const lastUpdate = new Date(quota.last_update);

    const isNewDay =
      lastUpdate.getFullYear() !== today.getFullYear() ||
      lastUpdate.getMonth() !== today.getMonth() ||
      lastUpdate.getDate() !== today.getDate();

    if (isNewDay) {
      // Archive the old quota before resetting (matching premium_quiz behaviour)
      if (userData.quotas) {
        userData.quotas.push(quota.toObject ? quota.toObject() : quota);
      }

      userData.quota = {
        last_update: today,
        daily_update: today,
        weekly_update: quota.weekly_update, // preserve weekly tracker
        freemium_update: today,
        point_per_week: quota.point_per_week, // preserve weekly points
        daily_questions: [],
        daily_questions_count: 0,
        freemium_daily_count: 0,
        subjects: [],
        daily_subjects: [],
      };

      userData.markModified("quota");
      await userData.save();
    }
  }
  // ────────────────────────────────────────────────────────────────────────

  res.json({ user: userData });
});

router.post("/account/delete", auth, async (req, res) => {
  const userId = req.user.userId;
  const { password } = req.body;

  if (!password) {
    return res
      .status(400)
      .json({ error: "Password is required to delete your account." });
  }

  const user = await User.findById(userId);
  if (!user) {
    return res.status(404).json({ error: "Account not found." });
  }

  const passValid = await bcrypt.compare(password, user.password);
  if (!passValid) {
    return res.status(400).json({ error: "Incorrect password." });
  }

  const schools = await School.find({
    $or: [
      { "students.user": userId },
      { "teachers.user": userId },
      { "classes.students": userId },
    ],
  });

  for (const school of schools) {
    school.students = (school.students || []).filter(
      (s) => s.user?.toString() !== userId.toString(),
    );
    school.teachers = (school.teachers || []).filter(
      (t) => t.user?.toString() !== userId.toString(),
    );
    (school.classes || []).forEach((cls) => {
      cls.students = (cls.students || []).filter(
        (s) => s?.toString() !== userId.toString(),
      );
    });
    await school.save();
  }

  await User.updateMany(
    { $or: [{ followers: userId }, { following: userId }] },
    {
      $pull: {
        followers: userId,
        following: userId,
      },
    },
  );

  if (user.avatar?.image) {
    // Best-effort and non-blocking: still delete the account if media cleanup fails.
    await removeReplacedMedia(user.avatar.image, null).catch(() => {});
  }

  await User.deleteOne({ _id: userId });

  res.json({
    status: "success",
    message: "Your account and personal data have been permanently deleted.",
  });
});

router.get("/userInfo", auth, async (req, res) => {
  const { userId } = req.query;
  const currentUserId = req.user.userId;

  const [userData, currentUser] = await Promise.all([
    User.findById(userId)
      .populate({ path: "school", select: "name" })
      .select(userSelector + " streak leaderboardRank following followers"),
    User.findById(currentUserId).select("following followers"),
  ]);

  if (!userData)
    return res.status(422).json("User data not found. Please sign in again");

  const today = new Date();
  const expiryDate = new Date(userData?.subscription?.expiry);

  if (expiryDate < today && userData?.subscription?.isActive) {
    userData.subscription.isActive = false;
    await userData.save();
  }

  // ── Relationship flags ────────────────────────────────────────────────────
  // isFollowingViewer: the viewed user follows the current user (they are a follower of viewer)
  // isViewerFollowing: the current user follows the viewed user
  const viewedFollowerIds =
    userData.followers?.map((id) => id.toString()) ?? [];
  const viewedFollowingIds =
    userData.following?.map((id) => id.toString()) ?? [];
  const currentUserIdStr = currentUserId.toString();
  const viewedUserIdStr = userId.toString();

  const isViewerFollowing =
    currentUser?.following?.some((id) => id.toString() === viewedUserIdStr) ??
    false;

  const isFollowingViewer =
    currentUser?.followers?.some((id) => id.toString() === viewedUserIdStr) ??
    false;

  // Strip the raw arrays from the response — only expose the flags
  const userObj = userData.toObject();
  delete userObj.following;
  delete userObj.followers;

  res.json({
    user: userObj,
    status: "success",
    relationship: {
      isViewerFollowing, // current user → viewed user
      isFollowingViewer, // viewed user → current user
      isSelf: currentUserIdStr === viewedUserIdStr,
    },
  });
});

router.get("/professionals", auth, async (req, res) => {
  const userId = req.user.userId;

  const userInfo = await User.findById(userId).select("accountType");

  if (userInfo.accountType !== "manager")
    return res
      .status(422)
      .send({ status: "failed", message: "Unauthorized request" });

  const pros = await User.aggregate([
    {
      $match: { accountType: "professional" },
    },
    {
      $lookup: {
        from: "subjects",
        localField: "subjects",
        foreignField: "_id",
        as: "subjects",
        pipeline: [
          {
            $project: { name: 1 },
          },
        ],
      },
    },
    {
      $lookup: {
        from: "questions",
        localField: "_id",
        foreignField: "user",
        as: "questionsCreated",
      },
    },
    {
      $lookup: {
        from: "topics",
        localField: "_id",
        foreignField: "user",
        as: "topicsCreated",
      },
    },
    {
      $addFields: {
        questionsCount: { $size: "$questionsCreated" },
        topicsCount: { $size: "$topicsCreated" },
      },
    },
    {
      $project: {
        username: 1,
        firstName: 1,
        lastName: 1,
        state: 1,
        email: 1,
        subjects: 1,
        lga: 1,
        avatar: 1,
        verified: 1,
        address: 1,
        contact: 1,
        questionsCount: 1,
        topicsCount: 1,
      },
    },
    {
      $sort: { verified: 1 },
    },
  ]);

  res.send({ status: "success", data: pros });
});

router.get("/pro_leaderboard", auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const {
      limit = 50,
      offset = 0,
      sortBy = "questionsCount", // questionsCount
    } = req.query;

    const proAcct = { $in: ["professional", "manager"] };
    const currentUserObjectId = new mongoose.Types.ObjectId(userId);

    // Build leaderboard pipeline
    const leaderboardPipeline = [
      {
        $match: {
          accountType: proAcct,
          verified: true, // Only include verified professionals
        },
      },
      {
        $lookup: {
          from: "questions",
          localField: "_id",
          foreignField: "user",
          as: "questionsCreated",
        },
      },
      {
        $addFields: {
          questionsCount: {
            $cond: {
              if: { $isArray: "$questionsCreated" },
              then: { $size: "$questionsCreated" },
              else: 0,
            },
          },
          isCurrentUser: { $eq: ["$_id", currentUserObjectId] },
        },
      },
      {
        $sort: {
          questionsCount: -1,
          _id: 1,
        },
      },
      // Add rank using window functions - FIXED: single field only
      {
        $setWindowFields: {
          sortBy: { questionsCount: -1 },
          output: {
            rank: {
              $rank: {},
            },
          },
        },
      },
      // Pagination
      { $skip: parseInt(offset) },
      { $limit: parseInt(limit) },
      {
        $project: {
          username: 1,
          firstName: 1,
          lastName: 1,
          avatar: 1,
          questionsCount: 1,
          state: 1,
          lga: 1,
          verified: 1,
          rank: 1,
          isCurrentUser: 1,
        },
      },
    ];

    const leaderboard = await User.aggregate(leaderboardPipeline);

    // Get current user's rank (if not in paginated results)
    const currentUserRankPipeline = [
      {
        $match: {
          accountType: proAcct,
          verified: true,
        },
      },
      {
        $lookup: {
          from: "questions",
          localField: "_id",
          foreignField: "user",
          as: "questionsCreated",
        },
      },
      {
        $addFields: {
          questionsCount: {
            $cond: {
              if: { $isArray: "$questionsCreated" },
              then: { $size: "$questionsCreated" },
              else: 0,
            },
          },
        },
      },
      {
        $sort: {
          questionsCount: -1,
          _id: 1,
        },
      },
      // FIXED: single field only in sortBy
      {
        $setWindowFields: {
          sortBy: { questionsCount: -1 },
          output: {
            rank: {
              $rank: {},
            },
          },
        },
      },
      {
        $match: {
          _id: currentUserObjectId,
        },
      },
      {
        $project: {
          rank: 1,
          questionsCount: 1,
          username: 1,
          firstName: 1,
          lastName: 1,
          avatar: 1,
        },
      },
    ];

    const currentUserRank = await User.aggregate(currentUserRankPipeline);

    // Get total count
    const totalCountPipeline = [
      {
        $match: {
          accountType: proAcct,
          verified: true,
        },
      },
      { $count: "total" },
    ];

    const totalResult = await User.aggregate(totalCountPipeline);
    const totalProfessionals =
      totalResult.length > 0 ? totalResult[0].total : 0;

    return res.json({
      success: true,
      data: {
        leaderboard,
        currentUser: currentUserRank.length > 0 ? currentUserRank[0] : null,
        pagination: {
          total: totalProfessionals,
          limit: parseInt(limit),
          offset: parseInt(offset),
          hasMore: parseInt(offset) + leaderboard.length < totalProfessionals,
        },
        filters: {
          sortBy,
        },
      },
    });
  } catch (error) {
    console.error("Pro leaderboard error:", error);
    return res.status(500).json({
      error: "Failed to fetch professional leaderboard",
      message: error.message,
    });
  }
});

router.post("/activity", auth, async (req, res) => {
  const userId = req.user.userId;

  await logUserActivityDay(userId);
  await syncUserStreak(userId);

  res.send({ status: "success" });
});

/**
 * GET /api/leaderboard/global
 * Global leaderboard for all verified students
 * Supports pagination and filtering by timeframe
 */
/**
 * GET /api/leaderboard/global
 * Global leaderboard for all verified students
 * Supports pagination and filtering by timeframe
 */
router.get("/leaderboard/global", auth, async (req, res) => {
  try {
    const currentUserId = req.user.userId;
    const {
      limit = 50,
      offset = 0,
      timeframe = "all-time", // 'all-time', 'weekly', 'monthly'
      sortBy = "totalPoints", // 'totalPoints', 'points', 'streak'
    } = req.query;

    const currentUserObjectId = new mongoose.Types.ObjectId(currentUserId);

    // Determine date filter based on timeframe
    let dateFilter = {};
    const now = new Date();

    switch (timeframe) {
      case "weekly":
        const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
        dateFilter = { "quota.weekly_update": { $gte: weekAgo } };
        break;
      case "monthly":
        const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
        dateFilter = { "quota.last_update": { $gte: monthAgo } };
        break;
      case "all-time":
      default:
        dateFilter = {};
    }

    // Determine sort field
    let sortField = {};
    switch (sortBy) {
      case "points":
        sortField = { points: -1, totalPoints: -1 };
        break;
      case "streak":
        sortField = { streak: -1, totalPoints: -1 };
        break;
      case "totalPoints":
      default:
        sortField = { totalPoints: -1, points: -1 };
    }

    const leaderboardPipeline = [
      // Match only verified students
      {
        $match: {
          accountType: "student",
          ...dateFilter,
        },
      },

      // Lookup school verification
      {
        $lookup: {
          from: "schools",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $in: ["$$userId", "$students.user"],
                },
              },
            },
            {
              $project: {
                _id: 1,
                name: 1,
                type: 1,
                state: 1,
                studentRecord: {
                  $arrayElemAt: [
                    {
                      $filter: {
                        input: "$students",
                        as: "s",
                        cond: { $eq: ["$$s.user", "$$userId"] },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          ],
          as: "schoolData",
        },
      },

      // Transform school data
      {
        $addFields: {
          school: {
            $cond: [
              { $gt: [{ $size: "$schoolData" }, 0] },
              {
                _id: { $arrayElemAt: ["$schoolData._id", 0] },
                name: { $arrayElemAt: ["$schoolData.name", 0] },
                type: { $arrayElemAt: ["$schoolData.type", 0] },
                state: { $arrayElemAt: ["$schoolData.state", 0] },
                verified: {
                  $arrayElemAt: ["$schoolData.studentRecord.verified", 0],
                },
              },
              null,
            ],
          },
        },
      },

      // Only verified students
      {
        $match: {
          "school.verified": true,
        },
      },

      // Calculate additional stats
      {
        $addFields: {
          isCurrentUser: { $eq: ["$_id", currentUserObjectId] },
          followersCount: { $size: { $ifNull: ["$followers", []] } },
          followingCount: { $size: { $ifNull: ["$following", []] } },
        },
      },

      // Sort by selected criteria
      { $sort: { ...sortField, _id: 1 } },

      // Add rank before pagination
      {
        $setWindowFields: {
          sortBy:
            sortBy === "points"
              ? { points: -1 }
              : sortBy === "streak"
                ? { streak: -1 }
                : { totalPoints: -1 },
          output: {
            rank: {
              $rank: {},
            },
          },
        },
      },

      // Pagination
      { $skip: parseInt(offset) },
      { $limit: parseInt(limit) },

      // Project final fields
      {
        $project: {
          username: 1,
          firstName: 1,
          lastName: 1,
          avatar: 1,
          points: 1,
          totalPoints: 1,
          streak: 1,
          verified: 1,
          school: 1,
          "class.level": 1,
          rank: 1,
          isCurrentUser: 1,
          followersCount: 1,
          followingCount: 1,
          quizStats: {
            totalQuizzes: "$quizStats.totalQuizzes",
            totalWins: "$quizStats.totalWins",
            averageScore: "$quizStats.averageScore",
            accuracyRate: "$quizStats.accuracyRate",
          },
        },
      },
    ];

    const leaderboard = await User.aggregate(leaderboardPipeline);

    // Get current user's rank (if not in the paginated results)
    const currentUserRankPipeline = [
      {
        $match: {
          accountType: "student",
          ...dateFilter,
        },
      },
      {
        $lookup: {
          from: "schools",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $in: ["$$userId", "$students.user"],
                },
              },
            },
            {
              $project: {
                studentRecord: {
                  $arrayElemAt: [
                    {
                      $filter: {
                        input: "$students",
                        as: "s",
                        cond: { $eq: ["$$s.user", "$$userId"] },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          ],
          as: "schoolData",
        },
      },
      {
        $addFields: {
          isVerified: {
            $cond: [
              { $gt: [{ $size: "$schoolData" }, 0] },
              { $arrayElemAt: ["$schoolData.studentRecord.verified", 0] },
              false,
            ],
          },
        },
      },
      {
        $match: {
          isVerified: true,
        },
      },
      { $sort: { ...sortField, _id: 1 } },
      {
        $setWindowFields: {
          sortBy:
            sortBy === "points"
              ? { points: -1 }
              : sortBy === "streak"
                ? { streak: -1 }
                : { totalPoints: -1 },
          output: {
            rank: {
              $rank: {},
            },
          },
        },
      },
      {
        $match: {
          _id: currentUserObjectId,
        },
      },
      {
        $project: {
          rank: 1,
          points: 1,
          totalPoints: 1,
          streak: 1,
        },
      },
    ];

    const currentUserRank = await User.aggregate(currentUserRankPipeline);

    // Get total count
    const totalCountPipeline = [
      {
        $match: {
          accountType: "student",
          ...dateFilter,
        },
      },
      {
        $lookup: {
          from: "schools",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $in: ["$$userId", "$students.user"],
                },
              },
            },
            {
              $project: {
                studentRecord: {
                  $arrayElemAt: [
                    {
                      $filter: {
                        input: "$students",
                        as: "s",
                        cond: { $eq: ["$$s.user", "$$userId"] },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          ],
          as: "schoolData",
        },
      },
      {
        $addFields: {
          isVerified: {
            $cond: [
              { $gt: [{ $size: "$schoolData" }, 0] },
              { $arrayElemAt: ["$schoolData.studentRecord.verified", 0] },
              false,
            ],
          },
        },
      },
      {
        $match: {
          isVerified: true,
        },
      },
      { $count: "total" },
    ];

    const totalResult = await User.aggregate(totalCountPipeline);
    const totalUsers = totalResult.length > 0 ? totalResult[0].total : 0;

    return res.json({
      success: true,
      data: {
        leaderboard,
        currentUser: currentUserRank.length > 0 ? currentUserRank[0] : null,
        pagination: {
          total: totalUsers,
          limit: parseInt(limit),
          offset: parseInt(offset),
          hasMore: parseInt(offset) + leaderboard.length < totalUsers,
        },
        filters: {
          timeframe,
          sortBy,
        },
      },
    });
  } catch (error) {
    console.error("Global leaderboard error:", error);
    return res.status(500).json({
      error: "Failed to fetch global leaderboard",
      message: error.message,
    });
  }
});

router.get("/friends", auth, async (req, res) => {
  const profileUserId = new mongoose.Types.ObjectId(req.user.userId);

  const [result] = await User.aggregate([
    /* ===========================
     1. TARGET USER
  ============================ */
    { $match: { _id: profileUserId } },

    /* ===========================
     2. NORMALIZE
  ============================ */
    {
      $addFields: {
        followers: { $ifNull: ["$followers", []] },
        following: { $ifNull: ["$following", []] },
      },
    },

    /* ===========================
     3. IDS + COUNTS
  ============================ */
    {
      $addFields: {
        mutualIds: { $setIntersection: ["$followers", "$following"] },
        followersCount: { $size: "$followers" },
        followingCount: { $size: "$following" },
      },
    },
    {
      $addFields: {
        mutualsCount: { $size: "$mutualIds" },
      },
    },

    /* ===========================
     4. FOLLOWERS
  ============================ */
    {
      $lookup: {
        from: "users",
        let: {
          ids: "$followers",
          myFollowing: "$following",
          myFollowers: "$followers",
        },
        pipeline: [
          { $match: { $expr: { $in: ["$_id", "$$ids"] } } },

          /* school */
          {
            $lookup: {
              from: "schools",
              let: { uid: "$_id" },
              pipeline: [
                { $match: { $expr: { $in: ["$$uid", "$students.user"] } } },
                {
                  $project: {
                    _id: 1,
                    name: 1,
                    studentRecord: {
                      $arrayElemAt: [
                        {
                          $filter: {
                            input: "$students",
                            as: "s",
                            cond: { $eq: ["$$s.user", "$$uid"] },
                          },
                        },
                        0,
                      ],
                    },
                  },
                },
              ],
              as: "school",
            },
          },

          {
            $addFields: {
              school: {
                $cond: [
                  { $gt: [{ $size: "$school" }, 0] },
                  {
                    _id: { $arrayElemAt: ["$school._id", 0] },
                    name: { $arrayElemAt: ["$school.name", 0] },
                    verified: {
                      $arrayElemAt: ["$school.studentRecord.verified", 0],
                    },
                  },
                  null,
                ],
              },

              status: {
                $switch: {
                  branches: [
                    {
                      case: {
                        $and: [
                          { $in: ["$_id", "$$myFollowing"] },
                          { $in: ["$_id", "$$myFollowers"] },
                        ],
                      },
                      then: "accepted",
                    },
                    {
                      case: { $in: ["$_id", "$$myFollowing"] },
                      then: "pending",
                    },
                    {
                      case: { $in: ["$_id", "$$myFollowers"] },
                      then: "follower",
                    },
                  ],
                  default: "none",
                },
              },
            },
          },

          {
            $project: {
              username: 1,
              firstName: 1,
              lastName: 1,
              avatar: 1,
              school: 1,
              status: 1,
            },
          },
        ],
        as: "followers",
      },
    },

    /* ===========================
     5. FOLLOWING
  ============================ */
    {
      $lookup: {
        from: "users",
        let: {
          ids: "$following",
          myFollowing: "$following",
          myFollowers: "$followers",
        },
        pipeline: [
          { $match: { $expr: { $in: ["$_id", "$$ids"] } } },

          /* school */
          {
            $lookup: {
              from: "schools",
              let: { uid: "$_id" },
              pipeline: [
                { $match: { $expr: { $in: ["$$uid", "$students.user"] } } },
                {
                  $project: {
                    _id: 1,
                    name: 1,
                    studentRecord: {
                      $arrayElemAt: [
                        {
                          $filter: {
                            input: "$students",
                            as: "s",
                            cond: { $eq: ["$$s.user", "$$uid"] },
                          },
                        },
                        0,
                      ],
                    },
                  },
                },
              ],
              as: "school",
            },
          },

          {
            $addFields: {
              school: {
                $cond: [
                  { $gt: [{ $size: "$school" }, 0] },
                  {
                    _id: { $arrayElemAt: ["$school._id", 0] },
                    name: { $arrayElemAt: ["$school.name", 0] },
                    verified: {
                      $arrayElemAt: ["$school.studentRecord.verified", 0],
                    },
                  },
                  null,
                ],
              },
              status: {
                $switch: {
                  branches: [
                    {
                      case: {
                        $and: [
                          { $in: ["$_id", "$$myFollowing"] },
                          { $in: ["$_id", "$$myFollowers"] },
                        ],
                      },
                      then: "accepted",
                    },
                    {
                      case: { $in: ["$_id", "$$myFollowers"] },
                      then: "follower",
                    },
                    {
                      case: { $in: ["$_id", "$$myFollowing"] },
                      then: "pending",
                    },
                  ],
                  default: "none",
                },
              },
            },
          },

          {
            $project: {
              username: 1,
              firstName: 1,
              lastName: 1,
              avatar: 1,
              school: 1,
              status: 1,
            },
          },
        ],
        as: "following",
      },
    },

    /* ===========================
     6. MUTUALS
  ============================ */
    {
      $lookup: {
        from: "users",
        let: {
          ids: "$mutualIds",
          myFollowing: "$following",
          myFollowers: "$followers",
        },
        pipeline: [
          { $match: { $expr: { $in: ["$_id", "$$ids"] } } },

          /* school */
          {
            $lookup: {
              from: "schools",
              let: { uid: "$_id" },
              pipeline: [
                { $match: { $expr: { $in: ["$$uid", "$students.user"] } } },
                {
                  $project: {
                    _id: 1,
                    name: 1,
                    studentRecord: {
                      $arrayElemAt: [
                        {
                          $filter: {
                            input: "$students",
                            as: "s",
                            cond: { $eq: ["$$s.user", "$$uid"] },
                          },
                        },
                        0,
                      ],
                    },
                  },
                },
              ],
              as: "school",
            },
          },

          {
            $addFields: {
              school: {
                $cond: [
                  { $gt: [{ $size: "$school" }, 0] },
                  {
                    _id: { $arrayElemAt: ["$school._id", 0] },
                    name: { $arrayElemAt: ["$school.name", 0] },
                    verified: {
                      $arrayElemAt: ["$school.studentRecord.verified", 0],
                    },
                  },
                  null,
                ],
              },
              status: "accepted",
            },
          },

          {
            $project: {
              username: 1,
              firstName: 1,
              lastName: 1,
              avatar: 1,
              school: 1,
              status: 1,
            },
          },
        ],
        as: "mutuals",
      },
    },

    /* ===========================
     7. CLEANUP
  ============================ */
    {
      $project: {
        followers: 1,
        following: 1,
        mutuals: 1,
        followersCount: 1,
        mutualsCount: 1,
        followingCount: 1,
        // mutualIds: 0,
        // password: 0,
        // __v: 0,
      },
    },
  ]);

  res.send({ status: "success", data: result });
});

router.get("/rewards", auth, async (req, res) => {
  const userId = req.user.userId;

  const userInfo = await User.findById(userId).select("rewards username");

  if (!userInfo)
    return res
      .status(422)
      .send({ status: "failed", message: "User not found!" });

  if (!userInfo?.rewards) {
    let referalToken = generateReferralToken(userInfo.username);
    let checker = await User.findOne({
      _id: { $ne: userInfo._id },
      "rewards.code": referalToken,
    });

    while (Boolean(checker)) {
      referalToken = generateReferralToken(userInfo.username);
      checker = await User.findOne({
        _id: { $ne: userInfo._id },
        "rewards.code": referalToken,
      });
    }

    userInfo.rewards = {
      code: referalToken,
      history: [],
      point: 0,
    };
    await userInfo.save();
  }

  res.send({ status: "success", data: userInfo.rewards });
});

router.get("/search_students", auth, async (req, res) => {
  const userId = req.user.userId;
  const { q } = req.query;

  const searchStage = q
    ? {
        $or: [
          { firstName: { $regex: q, $options: "i" } },
          { lastName: { $regex: q, $options: "i" } },
          { username: { $regex: q, $options: "i" } },
        ],
      }
    : {};

  const currentUserId = new mongoose.Types.ObjectId(userId);

  const result = await User.aggregate([
    // 1. Only students
    {
      $match: {
        accountType: "student",
        ...searchStage,
        _id: { $ne: currentUserId },
      },
    },
    /* ===========================
     2. SCHOOL LOOKUP
  ============================ */
    {
      $lookup: {
        from: "schools",
        let: { userId: "$_id" },
        pipeline: [
          {
            $match: {
              $expr: {
                $in: ["$$userId", "$students.user"],
              },
            },
          },
          {
            $project: {
              _id: 1,
              name: 1,
              studentRecord: {
                $arrayElemAt: [
                  {
                    $filter: {
                      input: "$students",
                      as: "s",
                      cond: { $eq: ["$$s.user", "$$userId"] },
                    },
                  },
                  0,
                ],
              },
            },
          },
        ],
        as: "school",
      },
    },

    {
      $addFields: {
        school: {
          $cond: [
            { $gt: [{ $size: "$school" }, 0] },
            {
              _id: { $arrayElemAt: ["$school._id", 0] },
              name: { $arrayElemAt: ["$school.name", 0] },
              verified: {
                $arrayElemAt: ["$school.studentRecord.verified", 0],
              },
            },
            null,
          ],
        },
      },
    },

    // 2. Normalize arrays (safety)
    {
      $addFields: {
        followers: { $ifNull: ["$followers", []] },
        following: { $ifNull: ["$following", []] },
      },
    },

    // 3. Compute counts
    {
      $addFields: {
        followersCount: { $size: "$followers" },
        followingCount: { $size: "$following" },

        // mutuals = users present in both followers & following
        mutualsCount: {
          $size: {
            $setIntersection: ["$followers", "$following"],
          },
        },
      },
    },

    // 4. Relationship flags relative to requester
    {
      $addFields: {
        isFollowing: { $in: [currentUserId, "$followers"] },
        isFollower: { $in: [currentUserId, "$following"] },
      },
    },

    // 5. Friend status
    {
      $addFields: {
        status: {
          $cond: [
            { $and: ["$isFollowing", "$isFollower"] },
            "mutual",
            {
              $cond: [
                "$isFollowing",
                "following",
                {
                  $cond: ["$isFollower", "follower", null],
                },
              ],
            },
          ],
        },
      },
    },

    // 6. Clean up output
    {
      $project: {
        // followers: 0,
        // following: 0,
        // isFollowing: 0,
        // isFollower: 0,
        // __v: 0,
        // password: 0,
        // tokens: 0,
        // tx_history: 0,
        // accountType: 0,
        // qBank: 0,
        // address: 0,
        username: 1,
        firstName: 1,
        lastName: 1,
        followersCount: 1,
        followingCount: 1,
        mutualsCount: 1,
        school: 1,
        avatar: 1,
        verified: 1,
        points: 1,
        status: 1,
      },
    },
  ]);

  res.send({ status: "success", data: result });
});

router.put("/rewards", auth, async (req, res) => {
  const userId = req.user.userId;

  const { rewardId, point } = req.body;

  if (!rewardId || !point)
    return res
      .status(422)
      .send({ status: "failed", message: "Incomplete reward data" });

  await User.updateOne(
    {
      _id: userId,
      "rewards.history._id": rewardId,
      "rewards.history.status": "pending",
    },
    {
      $set: {
        "rewards.history.$.status": "rewarded",
      },
      $inc: {
        points: point,
        totalPoints: point,
        "rewards.point": point,
      },
    },
  );

  res.send({ status: "success" });
});

router.put("/students", auth, async (req, res) => {
  const userId = req.user.userId;
  const { type, user } = req.body;
  try {
    const currentUserId = new mongoose.Types.ObjectId(userId);
    const targetUserId = new mongoose.Types.ObjectId(user);

    if (!["follow", "unfollow"].includes(type)) {
      return res.status(400).json({ message: "Invalid action type" });
    }

    if (currentUserId.equals(targetUserId)) {
      return res.status(400).json({ message: "You cannot follow yourself" });
    }

    // const session = await mongoose.startSession();
    // session.startTransaction();

    if (type === "follow") {
      // Add target to my following
      await User.updateOne(
        { _id: currentUserId },
        { $addToSet: { following: targetUserId } },
      );

      // Add me to target's followers
      await User.updateOne(
        { _id: targetUserId },
        { $addToSet: { followers: currentUserId } },
      );
    }

    if (type === "unfollow") {
      // Remove target from my following
      await User.updateOne(
        { _id: currentUserId },
        { $pull: { following: targetUserId } },
      );

      // Remove me from target's followers
      await User.updateOne(
        { _id: targetUserId },
        { $pull: { followers: currentUserId } },
      );
    }

    // await session.commitTransaction();
    // session.endSession();

    res.status(200).json({
      success: true,
      action: type,
    });

    if (type === "follow") {
      const currentUserInfo = await User.findById(userId).select(
        "username firstName lastName",
      );
      const targetUserInfo = await User.findById(user).select("expoPushToken");

      await expoNotifications([targetUserInfo.expoPushToken], {
        title: `New follower`,
        message: `${getFullName(currentUserInfo, true)} follows you now. Follow back now to become friends`,
        data: {},
      });
    }
  } catch (error) {
    console.error(error);
    return res.status(500).json({ message: "Something went wrong" });
  }
});

router.put("/professional", auth, async (req, res) => {
  const userId = req.user.userId;
  const { proId, subjects, action } = req.body;
  // action = 'verify' | 'reject' | 'revoke'

  const userInfo = await User.findById(userId).select(
    "accountType firstName lastName avatar username",
  );

  if (userInfo.accountType !== "manager")
    return res
      .status(422)
      .send({ status: "failed", message: "Unauthorized request" });

  if (!action)
    return res
      .status(422)
      .send({ status: "failed", message: "Missing action info!" });

  switch (action) {
    case "verify":
      await User.updateOne(
        { _id: proId },
        {
          $set: {
            verified: true,
            subjects: subjects?.map((item) => item?._id),
          },
        },
      );
      break;
    case "revoke":
      await User.updateOne(
        { _id: proId },
        {
          $set: {
            verified: false,
            subjects: [],
          },
        },
      );
      break;
    case "reject":
      await User.deleteOne({ _id: proId });
      break;

    default:
      break;
  }

  res.send({ status: "success" });
  const targetUserInfo = await User.findById(proId).select("expoPushToken");

  switch (action) {
    case "verify":
      await expoNotifications([targetUserInfo.expoPushToken], {
        title: "Verification Success",
        message:
          "Your account is now verified with access to professional featurs. Welcome to the Team",
        data: {},
        // image: userInfo?.avatar?.image?.uri
      });
      break;
    case "revoke":
      await expoNotifications([targetUserInfo.expoPushToken], {
        title: "Pro Access Revoked",
        message: "You can no longer access Pro Features. Please contact admin",
        data: {},
        // image: userInfo?.avatar?.image?.uri
      });
      break;
    case "reject":
      await expoNotifications([targetUserInfo.expoPushToken], {
        title: "Pro Access Rejected",
        message:
          "Sorry, You're not eligible to access Pro Features. Please contact admin",
        data: {},
        // image: userInfo?.avatar?.image?.uri
      });
      break;

    default:
      break;
  }
});

router.post(
  "/updateAvatar",
  [auth, uploadSingle, acceptBase64Image, processAndUpload("avatars")],
  async (req, res) => {
    console.log("[updateAvatar] request from", req.user.userId);
    // Objects created by THIS request (empty when the same image was already stored).
    const createdKeys = req.uploadedKeys || [];
    try {
      const imageData = req.body.file;

      if (!imageData || typeof imageData !== "object") {
        return res.status(400).json({
          status: "failed",
          message: "No image was received. Please pick an image and try again.",
        });
      }

      const user = await User.findById(req.user.userId).select("avatar");
      if (!user) {
        await discardUploads(createdKeys);
        return res
          .status(404)
          .json({ status: "failed", message: "User not found" });
      }

      const previous = user.avatar?.image
        ? { uri: user.avatar.image.uri, thumb: user.avatar.image.thumb }
        : null;

      /* ================= SAVE NEW AVATAR ================= */
      // $set only touches the avatar. Using user.save() would re-validate the
      // WHOLE account and fail for older accounts with incomplete/legacy fields.
      const lastUpdate = new Date();
      await User.updateOne(
        { _id: req.user.userId },
        { $set: { "avatar.image": imageData, "avatar.lastUpdate": lastUpdate } },
      );

      res.json({ avatar: { image: imageData, lastUpdate } });

      /* ============ CLEAN UP THE REPLACED AVATAR (after responding) ============ */
      removeReplacedMedia(previous, imageData).catch(() => {});
    } catch (err) {
      console.error("[updateAvatar]", err);
      await discardUploads(createdKeys);
      if (!res.headersSent) {
        res.status(500).json({
          status: "failed",
          message: "We couldn't update your photo. Please try again.",
        });
      }
    }
  },
);

router.post("/pro_reset", async (req, res) => {
  const { key, email } = req.body;

  if (key !== "mosdan@reset")
    return res
      .status(422)
      .send({ status: "failed", message: "Unauthorized request!" });
  const userInfo = await User.findOne({ email, accountType: "professional" });
  if (!userInfo)
    return res
      .status(422)
      .send({ status: "failed", message: "Professional Email not found!" });

  const newPass = "Gurupro1234";

  const salt = await bcrypt.genSalt(10);
  const hash = await bcrypt.hash(newPass, salt);

  userInfo.password = hash;

  await userInfo.save();

  res.send({ status: "success", message: `Password reset successful` });
});

router.patch("/announcements/read", auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    // const userRole = req.user.role; // assuming you store role
    // const userClass = req.user.class?.toLowerCase(); // if student
    const { schoolId } = req.body;

    if (!schoolId) {
      return res.status(400).json({
        success: false,
        message: "schoolId is required",
      });
    }

    if (!mongoose.Types.ObjectId.isValid(schoolId)) {
      return res.status(400).json({
        success: false,
        message: "Invalid schoolId",
      });
    }

    const school = await School.findById(schoolId).select("announcements");

    if (!school) {
      return res.status(404).json({
        success: false,
        message: "School not found",
      });
    }

    const userInfo = await User.findById(userId).select("accountType class");
    const userRole = userInfo.accountType;
    const userClass = userInfo.class?.level?.toLowerCase();

    let modified = 0;

    school.announcements.forEach((announcement) => {
      const alreadyRead = announcement.reads.includes(userId);

      if (alreadyRead) return;

      let shouldMarkRead = false;

      // SYSTEM or SCHOOL = for everybody
      if (["system", "school"].includes(announcement.type)) {
        shouldMarkRead = true;
      }

      // IMPORTANT or ALERT
      if (!shouldMarkRead) {
        if (announcement.visibility === "all") {
          shouldMarkRead = true;
        }

        if (
          announcement.visibility === "class" &&
          userRole === "student" &&
          announcement.classes?.includes(userClass)
        ) {
          shouldMarkRead = true;
        }

        if (announcement.visibility === "teacher" && userRole === "teacher") {
          shouldMarkRead = true;
        }
      }

      if (shouldMarkRead) {
        announcement.reads.push(userId);
        modified++;
      }
    });

    if (modified > 0) {
      await school.save();
    }

    return res.status(200).json({
      success: true,
      message: "Announcements marked as read",
      updated: modified,
    });
  } catch (err) {
    console.error("Mark announcements read error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
});

// Get all user transactions (money + points)
router.get("/transactions", auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const {
      page = 1,
      limit = 30,
      category, // Optional: filter by category (subscription, payout, refund, etc.)
      type, // Optional: filter by type (credit, debit, points)
    } = req.query;

    const skip = (page - 1) * limit;

    // Build query
    const query = { userId };
    if (category) query.category = category;
    if (type) query.transactionType = type;

    // Fetch transactions
    const transactions = await WalletTransaction.find(query)
      .sort({ createdAt: -1 })
      .limit(parseInt(limit))
      .skip(skip)
      .select(
        "transactionType category amount reference description metadata createdAt status",
      );

    const total = await WalletTransaction.countDocuments(query);

    res.json({
      success: true,
      data: {
        transactions,
        pagination: {
          total,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(total / limit),
          hasNextPage: page < Math.ceil(total / limit),
          hasPrevPage: page > 1,
        },
      },
    });
  } catch (error) {
    console.error("Fetch transactions error:", error);
    res.status(500).json({
      success: false,
      message: error.message,
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// DROP-IN REPLACEMENT for `router.post("/renew-subscription", ...)` in users.js
// (replace the whole existing route; nothing else in that file changes)
//
// Body: { value, days, payWith }
//   payWith: "points" (default) | "subscriptionPoints" | "both"
//     points             → spend GT points only (user.points)
//     subscriptionPoints → spend subscription points only
//     both               → subscription points first, GT points cover the rest
//
// Balances are deducted with one atomic, conditional update so two quick
// requests can never overspend.
// ─────────────────────────────────────────────────────────────────────────────
router.post("/renew-subscription", auth, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { value, days, payWith = "points" } = req.body;

    const cost = Number(value);
    const daysToAdd = Number(days);

    if (!Number.isFinite(daysToAdd) || daysToAdd <= 0) {
      return res.status(400).send({
        status: "failed",
        message: "Invalid subscription duration",
      });
    }
    if (!Number.isFinite(cost) || cost <= 0) {
      return res.status(400).send({
        status: "failed",
        message: "Invalid subscription cost",
      });
    }
    if (!["points", "subscriptionPoints", "both"].includes(payWith)) {
      return res.status(400).send({
        status: "failed",
        message: "Invalid payment source",
      });
    }

    const user = await User.findById(userId).select(
      "points subscriptionPoints subscription",
    );

    if (!user) {
      return res.status(404).send({
        status: "failed",
        message: "User not found",
      });
    }

    const availablePoints = user.points || 0;
    const availableSubPoints = user.subscriptionPoints || 0;

    // ── Work out how the cost is split ────────────────────────────────────
    let pointsSpend = 0;
    let subPointsSpend = 0;

    if (payWith === "points") {
      pointsSpend = cost;
    } else if (payWith === "subscriptionPoints") {
      subPointsSpend = cost;
    } else {
      subPointsSpend = Math.min(availableSubPoints, cost);
      pointsSpend = cost - subPointsSpend;
    }

    if (pointsSpend > availablePoints || subPointsSpend > availableSubPoints) {
      return res.status(422).send({
        status: "failed",
        message:
          payWith === "points"
            ? "Not enough Guru Tokens"
            : payWith === "subscriptionPoints"
              ? "Not enough subscription points"
              : "Not enough points (Guru Tokens + subscription points)",
      });
    }

    // ── New expiry ────────────────────────────────────────────────────────
    const today = new Date();
    const millisToAdd = daysToAdd * 24 * 60 * 60 * 1000;

    const startDate =
      user.subscription?.expiry && today < user.subscription.expiry
        ? new Date(user.subscription.expiry)
        : today;

    const newExpiry = new Date(startDate.getTime() + millisToAdd);

    // ── Atomic deduction + subscription update ────────────────────────────
    // (conditions only added for the balances actually being spent, because a
    //  missing field never satisfies $gte)
    const filter = { _id: userId };
    const inc = {};
    if (pointsSpend > 0) {
      filter.points = { $gte: pointsSpend };
      inc.points = -pointsSpend;
    }
    if (subPointsSpend > 0) {
      filter.subscriptionPoints = { $gte: subPointsSpend };
      inc.subscriptionPoints = -subPointsSpend;
    }

    const updated = await User.findOneAndUpdate(
      filter,
      {
        $inc: inc,
        $set: {
          "subscription.current": today,
          "subscription.expiry": newExpiry,
          "subscription.isActive": true,
        },
      },
      { new: true },
    ).select("points subscriptionPoints subscription");

    if (!updated) {
      return res.status(422).send({
        status: "failed",
        message: "Your balance changed. Please check your points and try again",
      });
    }

    // ── Ledger entry (never fails the renewal) ────────────────────────────
    try {
      const reference = `SUB_RENEW_${Date.now()}_${userId}`;

      await new WalletTransaction({
        accountType: "student",
        transactionType: "points", // doesn't affect wallet (cash) balance
        category: "subscription",
        amount: 0,
        balanceBefore: 0,
        balanceAfter: 0,
        reference,
        userId,
        description: `Subscription renewal - ${daysToAdd} days`,
        metadata: {
          pointsSpent: cost, // total cost (kept for the existing history UI)
          fromPoints: pointsSpend,
          fromSubscriptionPoints: subPointsSpend,
          payWith,
          pointsBalanceBefore: availablePoints,
          pointsBalanceAfter: updated.points || 0,
          subscriptionPointsBalanceBefore: availableSubPoints,
          subscriptionPointsBalanceAfter: updated.subscriptionPoints || 0,
          days: daysToAdd,
          newExpiry,
        },
        status: "completed",
      }).save();
    } catch (txErr) {
      console.error("renew-subscription ledger error:", txErr);
    }

    res.send({
      status: "success",
      message: "Subscription renewed successfully",
      data: {
        current: updated.subscription.current,
        expiry: updated.subscription.expiry,
        isActive: updated.subscription.isActive,
        pointsSpent: pointsSpend,
        subscriptionPointsSpent: subPointsSpend,
        pointsRemaining: updated.points || 0,
        subscriptionPointsRemaining: updated.subscriptionPoints || 0,
        daysAdded: daysToAdd,
      },
    });
  } catch (err) {
    console.error(err);
    res.status(500).send({
      status: "failed",
      message: "Subscription renewal failed",
    });
  }
});

router.get("/app_info", async (req, res) => {
  const appInfo = await AppInfo.findOne({ ID: "APP" });

  if (!appInfo)
    return res
      .status(422)
      .send({ status: "failed", message: "App info not found!" });

  res.send({ status: "success", data: appInfo });
});

router.put("/updateProfile", auth, async (req, res) => {
  const userId = req.user.userId;

  const userData = req.body;

  const update_object = {};

  const getNameVal = ["state", "lga", "preffix", "schoolLevel"];

  Object.entries(userData).map(([key, val]) => {
    update_object[key] = getNameVal.includes(key) ? val?.name : val;
  });

  const preffix = update_object?.preffix;

  if (update_object["gender"]) {
    update_object["gender"] = update_object["gender"]?.name;
  }

  if (Boolean(preffix)) {
    if (preffix == "mr.") {
      update_object["gender"] = "male";
    } else if (["ms.", "mrs."].includes(preffix)) {
      update_object["gender"] = "female";
    }
  }

  if (update_object["class"]) {
    update_object["class"] = {
      hasChanged: true,
      level: update_object["class"]?.name?.toLowerCase(),
    };
  }

  const updatedUser = await User.findByIdAndUpdate(
    userId,
    {
      $set: update_object,
    },
    {
      new: true,
    },
  ).select(fullUserSelector);

  // ── Auto-join students to Guru EduTech school ─────────────────────────────
  // Every new student is added as a verified member of the Guru EduTech school
  // so they have access to school features immediately after registration.

  if (updatedUser?.accountType === "student" && !updatedUser.school) {
    console.log("Hello " + updatedUser.username);
    try {
      const guruSchool = await School.findById(GURU_SCHOOL_ID);

      if (guruSchool) {
        const alreadyMember = guruSchool.students.some(
          (s) => s.user?.toString() === updatedUser._id.toString(),
        );

        if (!alreadyMember) {
          guruSchool.students.push({ user: updatedUser._id, verified: true });
          await guruSchool.save();
        }

        // Reflect school membership and verification on the User document
        await User.updateOne(
          { _id: updatedUser._id },
          {
            $set: {
              school: guruSchool._id,
              verified: true,
            },
          },
        );
      }
    } catch (schoolErr) {
      // Non-fatal — registration still succeeds if school join fails
      console.error("[register] Guru school auto-join error:", schoolErr);
    }
  }
  // ─────────────────────────────────────────────────────────────────────────

  res.json({ user: updatedUser });
});

router.get("/user_stats", auth, async (req, res) => {
  const userId = req.user.userId;
  const A_DAY = 1000 * 60 * 60 * 24;
  const A_WEEK = 1000 * 60 * 60 * 24 * 7;

  try {
    const userInfo = await User.findById(userId)
      .select("quota quotas points school invites totalPoints qBank")
      .populate("quota.subjects.subject", "name")
      .populate("quota.daily_subjects.subject", "name")
      .populate("invites.host", "username avatar firstName lastName")
      .lean();

    if (!userInfo) {
      return res.status(404).send({
        status: "failed",
        message: "User not found",
      });
    }

    const currentQuota = userInfo.quota;
    const isToday =
      currentQuota && new Date() - new Date(currentQuota.daily_update) < A_DAY;
    const isThisWeek =
      currentQuota &&
      new Date() - new Date(currentQuota.weekly_update) < A_WEEK;

    // Daily stats
    const dailyStats = {
      questionsAnswered: isToday ? currentQuota.daily_questions_count || 0 : 0,
      questionsRemaining:
        100 - (isToday ? currentQuota.daily_questions_count || 0 : 0),
      subjectsAnswered: isToday
        ? (currentQuota.daily_subjects || []).map((s) => ({
            subject: s.subject,
            questionsCount: s.questions_count,
            remainingQuestions: 50 - s.questions_count,
          }))
        : [],
      canAnswerMore: isToday
        ? (currentQuota.daily_questions_count || 0) < 100
        : true,
      lastUpdate: isToday ? currentQuota.daily_update : null,
    };

    // Weekly stats
    const weeklyStats = {
      pointsEarned: isThisWeek ? currentQuota.point_per_week || 0 : 0,
      questionsAnswered: isThisWeek
        ? currentQuota.daily_questions?.length || 0
        : 0,
      subjectsCount: isThisWeek
        ? new Set(currentQuota.subjects?.map((s) => s.subject.toString())).size
        : 0,
      weekStart: isThisWeek ? currentQuota.weekly_update : null,
    };

    // Overall stats
    const overallStats = {
      totalPoints: userInfo.totalPoints || 0,
      currentPoints: userInfo.points || 0,
      totalQuestionsAnswered: userInfo.qBank?.length || 0,
      weeklyHistory:
        userInfo.quotas?.map((q) => ({
          weekStart: q.weekly_update,
          pointsEarned: q.point_per_week,
          questionsAnswered: q.daily_questions?.length || 0,
        })) || [],
    };

    let invite = null;
    if (userInfo.accountType === "student") {
      const pendingInvites = userInfo?.invites?.filter(
        (invite) => invite.status === "pending",
      );

      if (pendingInvites[0]) {
        const sorted = [...pendingInvites].sort(
          (a, b) => new Date(a.createdAt) - new Date(b.createdAt),
        );
        invite = sorted[0];
      }
    }

    // ---------------- NOTIFICATIONS COUNT ----------------
    let notifications_count = 0;

    if (userInfo.school) {
      const school = await School.findById(userInfo.school)
        .select("announcements")
        .lean();

      if (school?.announcements?.length) {
        const userIdString = userId.toString();
        const userClassLevel = userInfo.class?.level?.toLowerCase();

        const unreadAnnouncements = school.announcements.filter(
          (announcement) => {
            const hasRead =
              announcement.reads?.some(
                (readerId) => readerId.toString() === userIdString,
              ) || false;

            const hasHidden =
              announcement.hides?.some(
                (hiddenId) => hiddenId.toString() === userIdString,
              ) || false;

            // 🚨 RULE 1: type system or school → visible to everybody
            if (
              announcement.type === "system" ||
              announcement.type === "school"
            ) {
              return !hasRead && !hasHidden;
            }

            // ---- VISIBILITY CHECK ----
            let isVisible = false;

            // Visible to everyone (via visibility field)
            if (announcement.visibility === "all") {
              isVisible = true;
            }

            // Visible to teachers only
            else if (
              announcement.visibility === "teacher" &&
              userInfo.accountType === "teacher"
            ) {
              isVisible = true;
            }

            // Visible to specific classes
            else if (
              announcement.visibility === "class" &&
              userInfo.accountType === "student" &&
              userClassLevel &&
              announcement.classes
                ?.map((c) => c.toLowerCase())
                .includes(userClassLevel)
            ) {
              isVisible = true;
            }

            return !hasRead && !hasHidden && isVisible;
          },
        );

        notifications_count = unreadAnnouncements.length;
      }
    }

    res.send({
      status: "success",
      data: {
        daily: dailyStats,
        weekly: weeklyStats,
        overall: overallStats,
        notificationsCount: notifications_count,
      },
      invite,
    });
  } catch (err) {
    console.error(err);
    return res.status(422).send({
      status: "failed",
      message: "Failed to fetch stats",
      error: err.message,
    });
  }
});

router.get("/check_limits", auth, async (req, res) => {
  const userId = req.user.userId;
  const A_DAY = 1000 * 60 * 60 * 24;

  try {
    const userInfo = await User.findById(userId)
      .select("quota")
      .populate("quota.daily_subjects.subject", "name")
      .lean();

    if (!userInfo) {
      return res.status(404).send({
        status: "failed",
        message: "User not found",
      });
    }

    const currentQuota = userInfo.quota;
    const isToday =
      currentQuota && new Date() - new Date(currentQuota.daily_update) < A_DAY;

    const dailyQuestionsCount = isToday
      ? currentQuota.daily_questions_count || 0
      : 0;
    const dailySubjects = isToday ? currentQuota.daily_subjects || [] : [];

    res.send({
      status: "success",
      data: {
        totalQuestionsRemaining: 100 - dailyQuestionsCount,
        totalQuestionsAnswered: dailyQuestionsCount,
        maxQuestionsPerDay: 100,
        maxQuestionsPerSubject: 50,
        maxSubjectsPerDay: 2,
        subjectsToday: dailySubjects.map((s) => ({
          subject: s.subject,
          questionsAnswered: s.questions_count,
          questionsRemaining: 50 - s.questions_count,
        })),
        canAnswerMore: dailyQuestionsCount < 100,
        canAddSubject: dailySubjects.length < 2,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(422).send({
      status: "failed",
      message: "Failed to check limits",
      error: err.message,
    });
  }
});

/**
 * GET /api/users/suggestions/friends
 * Smart friend suggestions based on multiple criteria
 */
router.get("/suggestions", auth, async (req, res) => {
  try {
    const currentUserId = req.user.userId;
    const {
      limit = 20,
      offset = 0,
      accountType, // Optional filter by account type
    } = req.query;

    // Get current user with all relationship data
    const currentUser = await User.findById(currentUserId)
      .select("following followers school class.level subjects accountType")
      .lean();

    if (!currentUser) {
      return res.status(404).json({ error: "User not found" });
    }

    // Build exclusion list (users to NOT suggest)
    const excludedUserIds = new Set([
      currentUserId.toString(),
      ...(currentUser.following || []).map((id) => id.toString()),
      ...(currentUser.followers || []).map((id) => id.toString()),
    ]);

    const currentUserObjectId = new mongoose.Types.ObjectId(currentUserId);

    // Build match criteria with scoring weights
    const matchPipeline = [
      // Exclude current user and existing connections
      {
        $match: {
          _id: {
            $nin: Array.from(excludedUserIds).map(
              (id) => new mongoose.Types.ObjectId(id),
            ),
          },
          accountType: "student", // Only students
        },
      },

      /* ===========================
         SCHOOL LOOKUP & VERIFICATION
      ============================ */
      {
        $lookup: {
          from: "schools",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $in: ["$$userId", "$students.user"],
                },
              },
            },
            {
              $project: {
                _id: 1,
                name: 1,
                type: 1,
                state: 1,
                studentRecord: {
                  $arrayElemAt: [
                    {
                      $filter: {
                        input: "$students",
                        as: "s",
                        cond: { $eq: ["$$s.user", "$$userId"] },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          ],
          as: "schoolData",
        },
      },

      // Transform school data
      {
        $addFields: {
          schoolInfo: {
            $cond: [
              { $gt: [{ $size: "$schoolData" }, 0] },
              {
                _id: { $arrayElemAt: ["$schoolData._id", 0] },
                name: { $arrayElemAt: ["$schoolData.name", 0] },
                type: { $arrayElemAt: ["$schoolData.type", 0] },
                state: { $arrayElemAt: ["$schoolData.state", 0] },
                verified: {
                  $arrayElemAt: ["$schoolData.studentRecord.verified", 0],
                },
              },
              null,
            ],
          },
        },
      },

      // FILTER: Only verified students with schools
      {
        $match: {
          "schoolInfo.verified": true,
        },
      },

      // Normalize arrays for safe operations
      {
        $addFields: {
          followers: { $ifNull: ["$followers", []] },
          following: { $ifNull: ["$following", []] },
          subjects: { $ifNull: ["$subjects", []] },
        },
      },

      // Add calculated scoring fields
      {
        $addFields: {
          // Different school bonus (encourage cross-school connections)
          differentSchoolScore: {
            $cond: [
              {
                $and: [
                  { $ne: [currentUser.school, null] },
                  { $ne: ["$schoolInfo._id", null] },
                  { $ne: ["$schoolInfo._id", currentUser.school] },
                ],
              },
              20,
              1,
            ],
          },

          // Same state/region score (proximity matters)
          sameRegionScore: {
            $cond: [
              {
                $and: [
                  { $ne: [currentUser.state, null] },
                  { $eq: ["$schoolInfo.state", currentUser.state] },
                ],
              },
              15,
              0,
            ],
          },

          // Class level match score (academic peer level)
          classScore: {
            $cond: [
              {
                $and: [
                  { $ne: [currentUser.class?.level, null] },
                  { $eq: ["$class.level", currentUser.class?.level] },
                ],
              },
              25,
              0,
            ],
          },

          // Account type match score
          accountTypeScore: {
            $cond: [{ $eq: ["$accountType", currentUser.accountType] }, 10, 0],
          },

          // Mutual followers score (STRONGEST social proof)
          mutualFollowersCount: {
            $size: {
              $setIntersection: ["$followers", currentUser.following || []],
            },
          },

          // Mutual following score (bidirectional connections)
          mutualFollowingCount: {
            $size: {
              $setIntersection: ["$following", currentUser.following || []],
            },
          },

          // People who follow YOU that also follow this user (strong relevance)
          yourFollowersAlsoFollowCount: {
            $size: {
              $setIntersection: ["$followers", currentUser.followers || []],
            },
          },

          // People YOU follow who also follow this user (discovered through network)
          followedByYourNetworkCount: {
            $size: {
              $setIntersection: ["$followers", currentUser.following || []],
            },
          },
        },
      },

      // Calculate mutual connection score (HIGHEST WEIGHT - Social Proof)
      {
        $addFields: {
          mutualConnectionScore: {
            $add: [
              { $multiply: ["$mutualFollowersCount", 8] }, // People you both follow
              { $multiply: ["$mutualFollowingCount", 8] }, // People who follow both
              { $multiply: ["$followedByYourNetworkCount", 6] }, // Followed by your connections
              { $multiply: ["$yourFollowersAlsoFollowCount", 5] }, // Your followers like them too
            ],
          },
        },
      },

      // Popular user bonus (social proof through follower count)
      {
        $addFields: {
          followersCount: { $size: "$followers" },
          followingCount: { $size: "$following" },
          popularityScore: {
            $cond: [
              { $gte: [{ $size: "$followers" }, 50] },
              15,
              {
                $cond: [
                  { $gte: [{ $size: "$followers" }, 20] },
                  10,
                  {
                    $cond: [{ $gte: [{ $size: "$followers" }, 10] }, 5, 0],
                  },
                ],
              },
            ],
          },
        },
      },

      // High performer bonus (top students get visibility)
      {
        $addFields: {
          performanceScore: {
            $cond: [
              { $gte: ["$totalPoints", 10000] },
              20,
              {
                $cond: [
                  { $gte: ["$totalPoints", 5000] },
                  15,
                  {
                    $cond: [
                      { $gte: ["$totalPoints", 2000] },
                      10,
                      {
                        $cond: [{ $gte: ["$totalPoints", 500] }, 5, 0],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },

      // Active streak bonus (engaged users)
      {
        $addFields: {
          streakScore: {
            $cond: [
              { $gte: ["$streak", 30] },
              15,
              {
                $cond: [
                  { $gte: ["$streak", 14] },
                  10,
                  {
                    $cond: [{ $gte: ["$streak", 7] }, 5, 0],
                  },
                ],
              },
            ],
          },
        },
      },

      // Calculate subject match score (for academic alignment)
      {
        $addFields: {
          subjectScore: {
            $multiply: [
              {
                $size: {
                  $setIntersection: ["$subjects", currentUser.subjects || []],
                },
              },
              8,
            ],
          },
        },
      },

      // Calculate activity score based on recent activity
      {
        $addFields: {
          activityScore: {
            $cond: [
              {
                $gte: [
                  "$quota.last_update",
                  new Date(Date.now() - 7 * 24 * 60 * 60 * 1000), // Last 7 days
                ],
              },
              10,
              0,
            ],
          },
        },
      },

      // Mutual connections count (for status field)
      {
        $addFields: {
          mutualsCount: {
            $size: {
              $setIntersection: ["$followers", "$following"],
            },
          },
        },
      },

      // Relationship flags relative to current user
      {
        $addFields: {
          isFollowing: { $in: [currentUserObjectId, "$followers"] },
          isFollower: { $in: [currentUserObjectId, "$following"] },
        },
      },

      // Friend status (same logic as search_students)
      {
        $addFields: {
          status: {
            $cond: [
              { $and: ["$isFollowing", "$isFollower"] },
              "mutual",
              {
                $cond: [
                  "$isFollowing",
                  "following",
                  {
                    $cond: ["$isFollower", "follower", null],
                  },
                ],
              },
            ],
          },
        },
      },

      // Calculate final relevance score with social proof emphasis
      {
        $addFields: {
          relevanceScore: {
            $add: [
              "$mutualConnectionScore", // 40-100+ points (HIGHEST - social proof)
              "$popularityScore", // 0-15 points (social validation)
              "$performanceScore", // 0-20 points (achievement)
              "$streakScore", // 0-15 points (engagement)
              "$classScore", // 0-25 points (academic peer)
              "$differentSchoolScore", // 0-20 points (cross-school networking)
              "$sameRegionScore", // 0-15 points (geographical relevance)
              "$accountTypeScore", // 0-10 points (user type match)
              "$subjectScore", // 0-40+ points (academic interests)
              "$activityScore", // 0-10 points (recent activity)
            ],
          },
        },
      },

      // Apply optional filters
      ...(accountType ? [{ $match: { accountType } }] : []),

      // Sort by relevance score (highest first)
      { $sort: { relevanceScore: -1, points: -1, createdAt: -1 } },

      // Pagination
      { $skip: parseInt(offset) },
      { $limit: parseInt(limit) },

      // Project only needed fields
      {
        $project: {
          username: 1,
          firstName: 1,
          lastName: 1,
          avatar: 1,
          accountType: 1,
          school: "$schoolInfo",
          "class.level": 1,
          points: 1,
          totalPoints: 1,
          streak: 1,
          verified: 1,
          followersCount: 1,
          followingCount: 1,
          mutualsCount: 1,
          status: 1,

          // Include match details for transparency
          matchDetails: {
            relevanceScore: "$relevanceScore",
            socialProof: {
              mutualConnections: "$mutualFollowersCount",
              followedByYourNetwork: "$followedByYourNetworkCount",
              yourFollowersAlsoFollow: "$yourFollowersAlsoFollowCount",
              totalFollowers: "$followersCount",
              totalFollowing: "$followingCount",
            },
            academicMatch: {
              sameClass: { $gt: ["$classScore", 0] },
              classLevel: "$class.level",
              sharedSubjects: {
                $size: {
                  $setIntersection: ["$subjects", currentUser.subjects || []],
                },
              },
            },
            networkingValue: {
              fromDifferentSchool: { $gt: ["$differentSchoolScore", 0] },
              sameRegion: { $gt: ["$sameRegionScore", 0] },
              isHighPerformer: { $gte: ["$totalPoints", 2000] },
              hasActiveStreak: { $gte: ["$streak", 7] },
              isRecentlyActive: { $gt: ["$activityScore", 0] },
            },
          },
        },
      },
    ];

    const suggestions = await User.aggregate(matchPipeline);

    // Get total count for pagination (with verified school filter)
    const totalCountPipeline = [
      {
        $match: {
          _id: {
            $nin: Array.from(excludedUserIds).map(
              (id) => new mongoose.Types.ObjectId(id),
            ),
          },
          accountType: "student",
        },
      },
      {
        $lookup: {
          from: "schools",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: {
                  $in: ["$$userId", "$students.user"],
                },
              },
            },
            {
              $project: {
                studentRecord: {
                  $arrayElemAt: [
                    {
                      $filter: {
                        input: "$students",
                        as: "s",
                        cond: { $eq: ["$$s.user", "$$userId"] },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          ],
          as: "schoolData",
        },
      },
      {
        $addFields: {
          isVerified: {
            $cond: [
              { $gt: [{ $size: "$schoolData" }, 0] },
              { $arrayElemAt: ["$schoolData.studentRecord.verified", 0] },
              false,
            ],
          },
        },
      },
      {
        $match: {
          isVerified: true,
        },
      },
      ...(accountType ? [{ $match: { accountType } }] : []),
      { $count: "total" },
    ];

    const totalResult = await User.aggregate(totalCountPipeline);
    const totalSuggestions = totalResult.length > 0 ? totalResult[0].total : 0;

    return res.json({
      success: true,
      data: {
        suggestions,
        pagination: {
          total: totalSuggestions,
          limit: parseInt(limit),
          offset: parseInt(offset),
          hasMore: parseInt(offset) + suggestions.length < totalSuggestions,
        },
      },
    });
  } catch (error) {
    console.error("Friend suggestions error:", error);
    return res.status(500).json({
      error: "Failed to fetch friend suggestions",
      message: error.message,
    });
  }
});

/**
 * GET /api/users/suggestions/friends/smart
 * Enhanced suggestions with categorized results
 */
router.get("/suggestions/smart", auth, async (req, res) => {
  try {
    const currentUserId = req.user.userId;
    const currentUser = await User.findById(currentUserId)
      .select("following followers school class.level subjects accountType")
      .lean();

    if (!currentUser) {
      return res.status(404).json({ error: "User not found" });
    }

    const excludedUserIds = new Set([
      currentUserId.toString(),
      ...(currentUser.following || []).map((id) => id.toString()),
      ...(currentUser.followers || []).map((id) => id.toString()),
    ]);

    const currentUserObjectId = new mongoose.Types.ObjectId(currentUserId);

    // Base pipeline for verified students
    const getVerifiedStudentsPipeline = (additionalMatch = {}) => [
      {
        $match: {
          _id: { $nin: Array.from(excludedUserIds) },
          accountType: "student",
          ...additionalMatch,
        },
      },
      {
        $lookup: {
          from: "schools",
          let: { userId: "$_id" },
          pipeline: [
            {
              $match: {
                $expr: { $in: ["$$userId", "$students.user"] },
              },
            },
            {
              $project: {
                _id: 1,
                name: 1,
                type: 1,
                studentRecord: {
                  $arrayElemAt: [
                    {
                      $filter: {
                        input: "$students",
                        as: "s",
                        cond: { $eq: ["$$s.user", "$$userId"] },
                      },
                    },
                    0,
                  ],
                },
              },
            },
          ],
          as: "schoolData",
        },
      },
      {
        $addFields: {
          school: {
            $cond: [
              { $gt: [{ $size: "$schoolData" }, 0] },
              {
                _id: { $arrayElemAt: ["$schoolData._id", 0] },
                name: { $arrayElemAt: ["$schoolData.name", 0] },
                type: { $arrayElemAt: ["$schoolData.type", 0] },
                verified: {
                  $arrayElemAt: ["$schoolData.studentRecord.verified", 0],
                },
              },
              null,
            ],
          },
        },
      },
      {
        $match: { "school.verified": true },
      },
      {
        $addFields: {
          followers: { $ifNull: ["$followers", []] },
          following: { $ifNull: ["$following", []] },
        },
      },
      {
        $addFields: {
          followersCount: { $size: "$followers" },
          followingCount: { $size: "$following" },
          mutualsCount: {
            $size: { $setIntersection: ["$followers", "$following"] },
          },
          isFollowing: { $in: [currentUserObjectId, "$followers"] },
          isFollower: { $in: [currentUserObjectId, "$following"] },
        },
      },
      {
        $addFields: {
          status: {
            $cond: [
              { $and: ["$isFollowing", "$isFollower"] },
              "mutual",
              {
                $cond: [
                  "$isFollowing",
                  "following",
                  { $cond: ["$isFollower", "follower", null] },
                ],
              },
            ],
          },
        },
      },
      {
        $project: {
          username: 1,
          firstName: 1,
          lastName: 1,
          avatar: 1,
          accountType: 1,
          school: 1,
          "class.level": 1,
          points: 1,
          verified: 1,
          streak: 1,
          followersCount: 1,
          followingCount: 1,
          mutualsCount: 1,
          status: 1,
        },
      },
    ];

    // Get categorized suggestions
    const [
      sameSchoolUsers,
      sameClassUsers,
      mutualConnectionUsers,
      activeUsers,
    ] = await Promise.all([
      // Same school
      currentUser.school
        ? User.aggregate([
            ...getVerifiedStudentsPipeline({
              school: currentUser.school,
            }),
            { $limit: 10 },
          ])
        : [],

      // Same class level
      currentUser.class?.level
        ? User.aggregate([
            ...getVerifiedStudentsPipeline({
              "class.level": currentUser.class.level,
            }),
            { $limit: 10 },
          ])
        : [],

      // Mutual connections
      User.aggregate([
        ...getVerifiedStudentsPipeline({
          followers: { $in: currentUser.following || [] },
        }),
        { $limit: 10 },
      ]),

      // Recently active
      User.aggregate([
        ...getVerifiedStudentsPipeline({
          "quota.last_update": {
            $gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
          },
        }),
        { $sort: { "quota.last_update": -1 } },
        { $limit: 10 },
      ]),
    ]);

    return res.json({
      success: true,
      data: {
        categories: {
          sameSchool: {
            title: "From Your School",
            users: sameSchoolUsers,
            count: sameSchoolUsers.length,
          },
          sameClass: {
            title: "In Your Class",
            users: sameClassUsers,
            count: sameClassUsers.length,
          },
          mutualConnections: {
            title: "People You May Know",
            users: mutualConnectionUsers,
            count: mutualConnectionUsers.length,
          },
          recentlyActive: {
            title: "Recently Active",
            users: activeUsers,
            count: activeUsers.length,
          },
        },
      },
    });
  } catch (error) {
    console.error("Smart friend suggestions error:", error);
    return res.status(500).json({
      error: "Failed to fetch smart suggestions",
      message: error.message,
    });
  }
});

// =============================================================================
// AUTO-JOIN UNAFFILIATED STUDENTS TO GURU EDUTECH SCHOOL
//
// POST /api/users/auto-join-guru
//
// Finds every student who is not a member of any school document and adds
// them to the Guru EduTech school as a verified student.  Idempotent — safe
// to call multiple times; students already in the school are skipped.
//
// Protection: requires the shared CRON_SECRET header (same key used in
// cron.js) so it can be triggered by a scheduler or an admin script.
//
//   Headers:  x-cron-secret: <CRON_SECRET>
//   Body:     (none required)
//
// Recommended: run daily via cron alongside the other cleanup jobs.
// =============================================================================
const AUTO_JOIN_SECRET = process.env.CRON_SECRET;

router.post("/auto-join-guru", async (req, res) => {
  // ── Auth guard ──────────────────────────────────────────────────────────
  const secret =
    req.headers["x-cron-secret"] || req.query.secret || req.body?.secret;
  if (!secret || secret !== AUTO_JOIN_SECRET) {
    return res.status(401).json({ success: false, message: "Unauthorised" });
  }

  // await User.updateMany(
  //   { school: "69b86446e290d18b5cca2e7f", accountType: "student" },
  //   { $unset: { school: "" } },
  // );

  // await Quiz.updateMany(
  //   { school: "69d62c539811541cfedd6581" },
  //   { $set: { school: GURU_SCHOOL_ID } },
  // );

  try {
    // ── 1. Load Guru EduTech school ────────────────────────────────────────
    const guruSchool = await School.findById(GURU_SCHOOL_ID);
    if (!guruSchool) {
      return res.status(404).json({
        success: false,
        message: "Guru EduTech school not found. Check GURU_SCHOOL_ID.",
      });
    }

    // ── 2. Collect IDs already in the school ──────────────────────────────
    const alreadyInSchool = new Set(
      guruSchool.students.map((s) => s.user?.toString()),
    );

    // ── 3. Find students not present in ANY school document ────────────────
    // Fast first-pass: students whose user.school field is null/missing AND
    // whose profile is complete enough to be placed in a real school context.
    //
    // Required fields:
    //   firstName, lastName       — identity
    //   class.level               — school placement
    //   email, emailVerified      — verified contact
    //   avatar.image.uri          — profile picture uploaded
    //   state, lga                — location
    //   contact                   — phone number
    //   gender                    — demographic
    const candidateStudents = await User.find(
      {
        accountType: "student",

        // Not already in a school
        $or: [
          { school: { $exists: false } },
          { school: null },
          { school: GURU_SCHOOL_ID },
        ],

        // ── Profile completeness requirements ───────────────────────────
        // All string fields must exist AND be non-empty strings.
        // avatar.image.uri must be a non-empty string.
        // emailVerified must be true.
        // class.level must be one of the valid enum values.
        firstName: { $exists: true, $ne: "" },
        lastName: { $exists: true, $ne: "" },
        "class.level": { $exists: true, $ne: "" },
        email: { $exists: true, $ne: "" },
        emailVerified: true,
        "avatar.image.uri": { $exists: true, $ne: "" },
        state: { $exists: true, $ne: "" },
        lga: { $exists: true, $ne: "" },
        contact: { $exists: true, $ne: "" },
        gender: { $exists: true, $ne: "" },
      },
      { _id: 1 },
    ).lean();

    if (!candidateStudents.length) {
      return res.json({
        success: true,
        message:
          "No unaffiliated students with complete profiles found — nothing to do",
        stats: {
          checked: 0,
          incompleteProfileSkipped: 0,
          joined: 0,
          alreadyMember: 0,
        },
      });
    }

    const candidateIds = candidateStudents.map((s) => s._id);

    // ── 4. Cross-check: some candidates may still appear in a school's
    //       students[] even if user.school wasn't backfilled ──────────────
    const schoolsContaining = await School.find(
      { "students.user": { $in: candidateIds } },
      { "students.user": 1 },
    ).lean();

    const trulyInASchool = new Set();
    schoolsContaining.forEach((school) => {
      (school.students || []).forEach((s) => {
        if (s.user) trulyInASchool.add(s.user.toString());
      });
    });

    const trulyUnaffiliated = candidateIds.filter(
      (id) => !trulyInASchool.has(id.toString()),
    );

    if (!trulyUnaffiliated.length) {
      return res.json({
        success: true,
        message:
          "All profile-complete candidates are already in a school after cross-check",
        stats: {
          checked: candidateIds.length,
          joined: 0,
          alreadyMember: 0,
        },
      });
    }

    // ── 5. Separate: new additions vs already in Guru school ──────────────
    const toAdd = trulyUnaffiliated.filter(
      (id) => !alreadyInSchool.has(id.toString()),
    );
    const alreadyMemberCount = trulyUnaffiliated.length - toAdd.length;

    // ── 6. Push new students into the Guru school ─────────────────────────
    if (toAdd.length > 0) {
      const newEntries = toAdd.map((id) => ({ user: id, verified: true }));
      guruSchool.students.push(...newEntries);
      await guruSchool.save();

      // Backfill user.school + user.verified on the User documents
      await User.updateMany(
        { _id: { $in: toAdd } },
        {
          $set: {
            school: guruSchool._id,
            verified: true,
          },
        },
      );
    }

    return res.json({
      success: true,
      message: `Auto-join complete. ${toAdd.length} student(s) with complete profiles added to Guru EduTech school.`,
      stats: {
        checked: candidateIds.length,
        trulyUnaffiliated: trulyUnaffiliated.length,
        joined: toAdd.length,
        alreadyMember: alreadyMemberCount,
      },
    });
  } catch (error) {
    console.error("[auto-join-guru]", error);
    return res.status(500).json({ success: false, message: error.message });
  }
});
module.exports = router;
