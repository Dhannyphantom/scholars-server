const express = require("express");
// const nodemailer = require("nodemailer");
const {
  getUploadUri,
  writeToJSONConsole,
  logUserActivityDay,
  syncUserStreak,
} = require("../controllers/helpers");
const auth = require("../middlewares/authRoutes");
const { Category } = require("../models/Category");
const { Subject } = require("../models/Subject");
const { Topic } = require("../models/Topic");
const { Question } = require("../models/Question");
const { User } = require("../models/User");
const { default: mongoose } = require("mongoose");
const { AppInfo } = require("../models/AppInfo");
const { Quiz } = require("../models/Quiz");

const { GoogleGenAI } = require("@google/genai");
const ai = new GoogleGenAI({ apiKey: process.env.GEN_KEY });

const Groq = require("groq-sdk");
const { School } = require("../models/School");
const {
  processAndUpload,
  uploadSingle,
  bodyData,
  discardUploads,
  removeReplacedMedia,
} = require("../middlewares/mediaStorage");

const groq = new Groq({
  apiKey: process.env.GROQ_KEY,
});

// True when another subject/category still points at this image, so a shared
// file (same image uploaded once, reused) is never deleted from under it.
const mediaStillUsed = async (url, excludeId) => {
  const match = {
    _id: { $ne: excludeId },
    $or: [{ "image.uri": url }, { "image.thumb": url }],
  };
  const [subject, category] = await Promise.all([
    Subject.exists(match),
    Category.exists(match),
  ]);
  return Boolean(subject || category);
};

const imageSnapshot = (doc) =>
  doc?.image?.uri ? { uri: doc.image.uri, thumb: doc.image.thumb } : null;

// ============================================================
// PAGINATION HELPER
// ============================================================
/**
 * Extracts and validates pagination params from req.query.
 * Returns { page, limit, skip }.
 */
function getPagination(query) {
  const page = Math.max(1, parseInt(query.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit) || 20));
  const skip = (page - 1) * limit;
  return { page, limit, skip };
}

/**
 * Builds a standard pagination meta object to attach to every response.
 */
function paginationMeta({ page, limit, total }) {
  const totalPages = Math.ceil(total / limit);
  return {
    page,
    limit,
    total,
    totalPages,
    hasMore: page < totalPages,
  };
}

const A_DAY = 1000 * 60 * 60 * 24; // A DAY
const A_WEEK = 1000 * 60 * 60 * 24 * 7; // A WEEK
const QUESTIONS_PER_SUBJECT = 25;
const REPEATED_QUESTION_POINTS = 0.2;
const MAX_DAILY_QUESTIONS = 100;
const MAX_QUESTIONS_PER_SUBJECT = 50;
const MAX_DAILY_SUBJECTS = 2;

const router = express.Router();

// ============================================================
// GET /category   – paginated
// ============================================================
router.get("/category", auth, async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);

  const [total, category] = await Promise.all([
    Category.countDocuments(),
    Category.find().select("name image").skip(skip).limit(limit),
  ]);

  res.send({
    status: "success",
    data: category,
    pagination: paginationMeta({ page, limit, total }),
  });
});

router.get("/subject_category", auth, async (req, res) => {
  const { categoryId } = req.query;
  const userId = req.user.userId;

  try {
    // Validate categoryId
    if (!categoryId) {
      return res.status(400).send({
        status: "failed",
        message: "Category ID is required",
      });
    }

    // Fetch user info with qBank
    const userInfo = await User.findById(userId)
      .select("subjects accountType qBank")
      .lean();

    if (!userInfo) {
      return res.status(404).send({
        status: "failed",
        message: "User not found",
      });
    }

    // Verify category exists
    const category =
      await Category.findById(categoryId).select("name subjects");

    if (!category) {
      return res.status(404).send({
        status: "failed",
        message: "Category not found",
      });
    }

    // Convert user's qBank to ObjectIds for matching
    const userQBank = (userInfo?.qBank || []).map(
      (entry) => new mongoose.Types.ObjectId(entry?.question?.toString()),
    );

    // Aggregate subjects with progress tracking for this category
    const subjects = await Subject.aggregate([
      // Filter to only subjects in this category
      {
        $match: { _id: { $in: category.subjects } },
      },

      // Lookup all questions for this subject
      {
        $lookup: {
          from: "questions",
          localField: "_id",
          foreignField: "subject",
          as: "allQuestions",
        },
      },

      // Lookup categories this subject belongs to
      {
        $lookup: {
          from: "categories",
          localField: "_id",
          foreignField: "subjects",
          as: "categories",
        },
      },

      // Add computed fields
      {
        $addFields: {
          // Total number of questions for this subject
          numberOfQuestions: { $size: "$allQuestions" },

          // Topic count
          topicCount: { $size: "$topics" },

          // Filter questions that user has answered
          answeredQuestions: {
            $filter: {
              input: "$allQuestions",
              as: "question",
              cond: { $in: ["$$question._id", userQBank] },
            },
          },
        },
      },

      // Add count of answered questions and progress
      {
        $addFields: {
          questionsAnswered: { $size: "$answeredQuestions" },
          progressPercentage: {
            $cond: {
              if: { $eq: ["$numberOfQuestions", 0] },
              then: 0,
              else: {
                $multiply: [
                  {
                    $divide: [
                      { $size: "$answeredQuestions" },
                      "$numberOfQuestions",
                    ],
                  },
                  100,
                ],
              },
            },
          },
        },
      },

      // Clean up - remove unnecessary fields
      {
        $project: {
          allQuestions: 0,
          answeredQuestions: 0,
          topics: 0,
        },
      },

      // Final projection - shape the output
      {
        $project: {
          _id: 1,
          name: 1,
          image: 1,
          numberOfQuestions: 1,
          questionsAnswered: 1,
          questionsRemaining: {
            $subtract: ["$numberOfQuestions", "$questionsAnswered"],
          },
          progressPercentage: {
            $round: ["$progressPercentage", 2],
          },
          topicCount: 1,
          categories: {
            _id: 1,
            name: 1,
          },
          isCompleted: {
            $eq: ["$numberOfQuestions", "$questionsAnswered"],
          },
          hasStarted: {
            $gt: ["$questionsAnswered", 0],
          },
        },
      },

      // Sort by progress (subjects in progress first, then by name)
      {
        $sort: {
          hasStarted: -1, // Started subjects first
          progressPercentage: -1, // Then by progress
          name: 1, // Then alphabetically
        },
      },
    ]);

    // Calculate category-specific statistics
    const stats = {
      totalSubjects: subjects.length,
      completedSubjects: subjects.filter((s) => s.isCompleted).length,
      inProgressSubjects: subjects.filter((s) => s.hasStarted && !s.isCompleted)
        .length,
      notStartedSubjects: subjects.filter((s) => !s.hasStarted).length,
      totalQuestions: subjects.reduce((sum, s) => sum + s.numberOfQuestions, 0),
      totalAnswered: subjects.reduce((sum, s) => sum + s.questionsAnswered, 0),
    };

    stats.overallProgress =
      stats.totalQuestions > 0
        ? ((stats.totalAnswered / stats.totalQuestions) * 100).toFixed(2)
        : 0;

    res.send({
      status: "success",
      data: subjects,
      meta: {
        categoryId: category._id,
        categoryName: category.name,
        userType: userInfo.accountType,
        stats,
      },
    });
  } catch (error) {
    console.error("Error fetching category subjects:", error);
    return res.status(500).send({
      status: "failed",
      message: "Failed to fetch category subjects",
      error: error.message,
    });
  }
});

// ============================================================
// GET /subjects   – paginated
// ============================================================
// ============================================================
// REPLACE the existing `router.get("/subjects", ...)` handler in your
// instance routes file with this one. Nothing else in that file changes.
//
// Changes vs. the old handler:
//   1. type === "jamb"  -> only subjects with jambEligible: true
//   2. For "jamb", the default page size is 100 (so the selector never
//      gets cut off at 20 subjects). `?limit=` still overrides it.
//   3. jambEligible / jambCompulsory are included in the response.
// ============================================================
router.get("/subjects", auth, async (req, res) => {
  // Normalise so "JAMB", "jamb " etc. all behave the same
  const type = String(req.query.type || "")
    .trim()
    .toLowerCase();
  const userId = req.user.userId;
  const { page, limit, skip } = getPagination(
    type === "jamb" ? { limit: 100, ...req.query } : req.query,
  );

  try {
    const userInfo = await User.findById(userId)
      .select("subjects accountType qBank")
      .lean();

    if (!userInfo) {
      return res
        .status(404)
        .send({ status: "failed", message: "User not found" });
    }

    let matchFilter = {};
    if (type === "pro_filter" && userInfo?.accountType === "professional") {
      matchFilter = { _id: { $in: userInfo.subjects } };
    } else if (type === "jamb") {
      // Tolerate values stored as true / "true" / 1
      matchFilter = { jambEligible: { $in: [true, "true", 1] } };
    }

    const userQBank = (userInfo?.qBank || []).map(
      (entry) => new mongoose.Types.ObjectId(entry.question.toString()),
    );

    // Count total matching subjects (before pagination)
    const total = await Subject.countDocuments(matchFilter);

    const subjects = await Subject.aggregate([
      { $match: matchFilter },
      { $skip: skip },
      { $limit: limit },
      {
        $lookup: {
          from: "questions",
          localField: "_id",
          foreignField: "subject",
          as: "allQuestions",
        },
      },
      {
        $lookup: {
          from: "categories",
          localField: "_id",
          foreignField: "subjects",
          as: "categories",
        },
      },
      {
        $addFields: {
          numberOfQuestions: { $size: "$allQuestions" },
          topicCount: { $size: "$topics" },
          answeredQuestions: {
            $filter: {
              input: "$allQuestions",
              as: "question",
              cond: { $in: ["$$question._id", userQBank] },
            },
          },
        },
      },
      {
        $addFields: {
          questionsAnswered: { $size: "$answeredQuestions" },
          progressPercentage: {
            $cond: {
              if: { $eq: ["$numberOfQuestions", 0] },
              then: 0,
              else: {
                $multiply: [
                  {
                    $divide: [
                      { $size: "$answeredQuestions" },
                      "$numberOfQuestions",
                    ],
                  },
                  100,
                ],
              },
            },
          },
        },
      },
      { $project: { allQuestions: 0, answeredQuestions: 0, topics: 0 } },
      {
        $project: {
          _id: 1,
          name: 1,
          image: 1,
          jambEligible: 1,
          jambCompulsory: 1,
          numberOfQuestions: 1,
          questionsAnswered: 1,
          questionsRemaining: {
            $subtract: ["$numberOfQuestions", "$questionsAnswered"],
          },
          progressPercentage: { $round: ["$progressPercentage", 2] },
          topicCount: 1,
          categories: { _id: 1, name: 1 },
          isCompleted: { $eq: ["$numberOfQuestions", "$questionsAnswered"] },
          hasStarted: { $gt: ["$questionsAnswered", 0] },
        },
      },
      {
        $sort: {
          hasStarted: -1,
          progressPercentage: -1,
          name: 1,
        },
      },
    ]);

    const stats = {
      totalSubjects: total,
      completedSubjects: subjects.filter((s) => s.isCompleted).length,
      inProgressSubjects: subjects.filter((s) => s.hasStarted && !s.isCompleted)
        .length,
      notStartedSubjects: subjects.filter((s) => !s.hasStarted).length,
      totalQuestions: subjects.reduce((sum, s) => sum + s.numberOfQuestions, 0),
      totalAnswered: subjects.reduce((sum, s) => sum + s.questionsAnswered, 0),
    };
    stats.overallProgress =
      stats.totalQuestions > 0
        ? ((stats.totalAnswered / stats.totalQuestions) * 100).toFixed(2)
        : 0;

    res.send({
      status: "success",
      data: subjects,
      pagination: paginationMeta({ page, limit, total }),
      meta: { userType: userInfo.accountType, stats },
    });
  } catch (error) {
    console.error("Error fetching subjects:", error);
    return res.status(500).send({
      status: "failed",
      message: "Failed to fetch subjects",
      error: error.message,
    });
  }
});

router.post("/subject_topics", auth, async (req, res) => {
  const userId = req.user.userId;
  const { subjects, category } = req.body;

  if (!subjects || !Array.isArray(subjects) || !subjects[0])
    return res
      .status(422)
      .send({ status: "failed", message: "Provide subject data" });

  if (!category)
    return res
      .status(422)
      .send({ status: "failed", message: "Provide category data" });

  const userInfo = await User.findById(userId).select("qBank").lean();
  if (!userInfo)
    return res
      .status(422)
      .send({ status: "failed", message: "User not found!" });

  const userQBank = (userInfo?.qBank || []).map((entry) =>
    entry.question.toString(),
  );

  let subjectList = await Subject.find({ _id: { $in: subjects } })
    .populate([
      {
        path: "topics",
        model: "Topic",
        select: "name questions categories",
        match: { categories: category }, // Only fetch topics that include this category
      },
    ])
    .select("name topics")
    .lean();

  subjectList = subjectList.map((subject) => {
    const topics = (subject.topics || []).map((topic, idx) => {
      const totalQuestions = topic.questions.length;

      const qBankCount = topic.questions.filter((questionId) =>
        userQBank.includes(questionId.toString()),
      ).length;

      return {
        _id: topic._id,
        name: topic.name,
        visible: idx === 0,
        hasStudied: false,
        totalQuestions,
        qBankQuestions: qBankCount,
        progress: totalQuestions > 0 ? (qBankCount / totalQuestions) * 100 : 0,
      };
    });

    return {
      _id: subject._id,
      name: subject.name,
      topics,
    };
  });

  res.send({ status: "success", data: subjectList });
});

// ============================================================
// GET /topic   – paginated
// ============================================================
router.get("/topic", auth, async (req, res) => {
  const userId = req.user.userId;
  const { subjectId } = req.query;
  const { page, limit, skip } = getPagination(req.query);

  const userInfo = await User.findById(userId).select("qBank").lean();
  if (!userInfo)
    return res
      .status(422)
      .send({ status: "failed", message: "User not found!" });

  const userQBank = (userInfo.qBank || []).map((entry) =>
    entry.question.toString(),
  );
  const subject = await Subject.findById(subjectId)
    .populate({ path: "topics", select: "name questions" })
    .select("-image -__v")
    .lean();

  if (!subject)
    return res
      .status(404)
      .send({ status: "failed", message: "Subject not found!" });

  const allTopics = subject.topics.map((topic) => {
    const totalQuestions = topic.questions.length;
    const qBankQuestions = topic.questions.filter((q) =>
      userQBank.includes(q._id.toString()),
    );
    return {
      _id: topic._id,
      name: topic.name,
      totalQuestions,
      qBankQuestions: qBankQuestions.length,
      progress: (qBankQuestions.length / (totalQuestions || 1)) * 100,
    };
  });

  const total = allTopics.length;
  const topics = allTopics.slice(skip, skip + limit);

  res.send({
    status: "success",
    data: topics,
    id: subjectId,
    pagination: paginationMeta({ page, limit, total }),
  });
});

// ============================================================
// GET /questions   – paginated
// ============================================================
router.get("/questions", auth, async (req, res) => {
  const { subjectId, topicId } = req.query;
  const { page, limit, skip } = getPagination(req.query);

  if (!subjectId)
    return res
      .status(422)
      .send({ status: "failed", message: "Please select a subject" });

  const populate = [
    { path: "subject", model: "Subject", select: "name" },
    { path: "topic", model: "Topic", select: "name" },
    { path: "categories", model: "Category", select: "name" },
  ];

  const filter =
    Boolean(topicId) && topicId !== "null"
      ? { subject: subjectId, topic: topicId }
      : { subject: subjectId };

  const [total, questions] = await Promise.all([
    Question.countDocuments(filter),
    Question.find(filter).populate(populate).skip(skip).limit(limit),
  ]);

  res.send({
    status: "success",
    data: questions,
    pagination: paginationMeta({ page, limit, total }),
  });
});

router.get("/my_questions", auth, async (req, res) => {
  try {
    const userId = req.user.userId;

    const pipeline = [
      { $match: { _id: new mongoose.Types.ObjectId(userId) } },
      { $project: { qBank: 1 } },
      { $unwind: "$qBank" },
      {
        $lookup: {
          from: "questions",
          let: { questionId: "$qBank.question" },
          pipeline: [
            { $match: { $expr: { $eq: ["$_id", "$$questionId"] } } },
            {
              $lookup: {
                from: "topics",
                localField: "topic",
                foreignField: "_id",
                as: "topicData",
              },
            },
            {
              $lookup: {
                from: "subjects",
                localField: "subject",
                foreignField: "_id",
                as: "subjectData",
              },
            },
            {
              $lookup: {
                from: "categories",
                localField: "categories",
                foreignField: "_id",
                as: "categoriesData",
              },
            },
            {
              $project: {
                question: 1,
                answers: 1,
                point: 1,
                timer: 1,
                isTheory: 1,
                questionLatex: 1, // NEW
                isLatex: 1, // NEW
                explanation: 1, // NEW
                explanationLatex: 1, // NEW
                content: 1, // NEW
                image: 1,
                topic: { $arrayElemAt: ["$topicData", 0] },
                subject: { $arrayElemAt: ["$subjectData", 0] },
                categories: "$categoriesData",
              },
            },
          ],
          as: "questionDetails",
        },
      },
      // FIX: qBank entries can point to questions that no longer exist,
      // which leaves `questionDetails` as []. $replaceRoot on a missing
      // value crashes the whole aggregation (error 40228). $unwind drops
      // documents whose array is empty, so orphaned entries are skipped,
      // and then we promote the single matched question to the root.
      { $unwind: "$questionDetails" },
      {
        $replaceRoot: { newRoot: "$questionDetails" },
      },
      // Add random field for shuffling
      {
        $addFields: {
          randomSort: { $rand: {} },
        },
      },
      // Group questions by subject and topic
      {
        $group: {
          _id: {
            subjectId: "$subject._id",
            subjectName: "$subject.name",
            topicId: "$topic._id",
            topicName: "$topic.name",
          },
          questions: {
            $push: {
              _id: "$_id",
              question: "$question",
              answers: "$answers",
              questionLatex: "$questionLatex", // NEW
              isLatex: "$isLatex", // NEW
              explanation: "$explanation", // NEW
              explanationLatex: "$explanationLatex", // NEW
              content: "$content", // NEW
              point: "$point",
              timer: "$timer",
              isTheory: "$isTheory",
              image: "$image",
              categories: "$categories",
              randomSort: "$randomSort",
            },
          },
        },
      },
      // Group topics within subjects
      {
        $group: {
          _id: {
            subjectId: "$_id.subjectId",
            subjectName: "$_id.subjectName",
          },
          topics: {
            $push: {
              _id: "$_id.topicId",
              name: "$_id.topicName",
              questions: "$questions",
              questionCount: { $size: "$questions" },
            },
          },
          totalQuestions: { $sum: { $size: "$questions" } },
        },
      },
      // Format the final output
      {
        $project: {
          _id: "$_id.subjectId",
          name: "$_id.subjectName",
          topics: 1,
          totalQuestions: 1,
        },
      },
      // Sort subjects by name
      { $sort: { name: 1 } },
    ];

    const subjects = await User.aggregate(pipeline);

    // Randomize questions within each topic and remove randomSort field
    subjects.forEach((subject) => {
      subject.topics.forEach((topic) => {
        // Sort by the random field
        topic.questions.sort((a, b) => a.randomSort - b.randomSort);
        // Remove the randomSort field from each question
        topic.questions.forEach((q) => delete q.randomSort);
      });
    });

    // Calculate total questions across all subjects
    const totalQuestions = subjects.reduce(
      (sum, subject) => sum + subject.totalQuestions,
      0,
    );

    res.send({
      success: true,
      data: subjects,
      totalQuestions,
      totalSubjects: subjects.length,
    });
  } catch (error) {
    console.error("Error fetching user qBank questions:", error);
    res.status(500).send({
      success: false,
      message: "Failed to fetch questions",
    });
  }
});

// router.put(
//   "/subject",
//   [auth, uploader.array("media", 2), mediaUploader],
//   async (req, res) => {
//     const data = req.data;

//     if (data?.delete) {
//       await Subject.deleteOne({ _id: data?._id });
//       await Category.updateMany(
//         { subjects: { $in: data?._id } },
//         {
//           $pull: {
//             subjects: data?._id,
//           },
//         },
//       );
//     } else {
//       if (data?.media) {
//         const media = getUploadUri(req.media, data?.bucket);

//         const asset = media.find((obj) => obj.key == data?.image?.assetId);
//         delete asset.key;

//         await Subject.updateOne(
//           { _id: data?._id },
//           {
//             $set: {
//               name: data?.name,
//               image: asset,
//             },
//           },
//         );
//       } else {
//         await Subject.updateOne(
//           { _id: data?._id },
//           {
//             $set: {
//               name: data?.name,
//             },
//           },
//         );
//       }
//       // update categories
//       const catIds = data.categories.map((item) => item._id);
//       await Category.updateMany(
//         { _id: { $nin: catIds } },
//         {
//           $pull: {
//             subjects: data?._id,
//           },
//         },
//       );
//       await Category.updateMany(
//         { _id: { $in: catIds } },
//         {
//           $addToSet: {
//             subjects: data?._id,
//           },
//         },
//       );
//     }

//     res.send({ status: "success" });
//   },
// );

router.put(
  "/subject",
  [
    auth,
    uploadSingle,
    // Stored under the subject's own id, so re-uploading the same image to the
    // same subject never creates a second file.
    processAndUpload("subjects", { owner: (req) => bodyData(req)?._id }),
  ],
  async (req, res) => {
    let imageSaved = false;
    try {
      const data = bodyData(req) || {};

      if (data?.delete) {
        const existing = await Subject.findById(data?._id).select("image");
        await Subject.deleteOne({ _id: data?._id });
        await Category.updateMany(
          { subjects: { $in: data?._id } },
          { $pull: { subjects: data?._id } },
        );
        removeReplacedMedia(imageSnapshot(existing), null, {
          inUse: (url) => mediaStillUsed(url, data?._id),
        }).catch(() => {});
      } else {
        if (req.body.file) {
          const existing = await Subject.findById(data?._id).select("image");
          const previous = imageSnapshot(existing);

          /* ================= SAVE WITH NEW IMAGE ================= */
          await Subject.updateOne(
            { _id: data?._id },
            { $set: { name: data?.name, image: req.body.file } },
          );
          imageSaved = true;

          /* ====== CLEAN UP THE REPLACED IMAGE (never blocks the user) ====== */
          removeReplacedMedia(previous, req.body.file, {
            inUse: (url) => mediaStillUsed(url, data?._id),
          }).catch(() => {});
        } else {
          await Subject.updateOne(
            { _id: data?._id },
            { $set: { name: data?.name } },
          );
        }

        /* ================= UPDATE CATEGORIES ================= */
        const catIds = data.categories.map((item) => item._id);
        await Category.updateMany(
          { _id: { $nin: catIds } },
          { $pull: { subjects: data?._id } },
        );
        await Category.updateMany(
          { _id: { $in: catIds } },
          { $addToSet: { subjects: data?._id } },
        );
      }

      res.send({ status: "success" });
    } catch (err) {
      console.log({ err });
      if (!imageSaved) await discardUploads(req.uploadedKeys);
      res.status(500).json({
        status: "failed",
        message: "Subject update failed!",
        error: err.message,
      });
    }
  },
);

router.put(
  "/category",
  [
    auth,
    uploadSingle,
    processAndUpload("categories", { owner: (req) => bodyData(req)?._id }),
  ],
  async (req, res) => {
    let imageSaved = false;
    try {
      const data = bodyData(req) || {};

      if (data?.delete) {
        const existing = await Category.findById(data?._id).select("image");
        await Category.deleteOne({ _id: data?._id });
        removeReplacedMedia(imageSnapshot(existing), null, {
          inUse: (url) => mediaStillUsed(url, data?._id),
        }).catch(() => {});
      } else {
        if (req.body.file) {
          const existing = await Category.findById(data?._id).select("image");
          const previous = imageSnapshot(existing);

          /* ================= SAVE WITH NEW IMAGE ================= */
          await Category.updateOne(
            { _id: data?._id },
            { $set: { name: data?.name, image: req.body.file } },
          );
          imageSaved = true;

          /* ====== CLEAN UP THE REPLACED IMAGE (never blocks the user) ====== */
          removeReplacedMedia(previous, req.body.file, {
            inUse: (url) => mediaStillUsed(url, data?._id),
          }).catch(() => {});
        } else {
          await Category.updateOne(
            { _id: data?._id },
            { $set: { name: data?.name } },
          );
        }
      }

      res.send({ status: "success" });
    } catch (err) {
      if (!imageSaved) await discardUploads(req.uploadedKeys);
      res.status(500).json({
        status: "failed",
        message: "Category update failed!",
        error: err.message,
      });
    }
  },
);

// router.put(
//   "/category",
//   [auth, uploadSingle, processAndUpload("categories")],
//   async (req, res) => {
//     const data = req.body.file
//       ? JSON.parse(req.body.data) // FormData path — data is a JSON string
//       : req.body;

//     if (data?.delete) {
//       await Category.deleteOne({ _id: data?._id });
//     } else {
//       if (data?.media) {
//         const media = getUploadUri(req.media, data?.bucket);

//         const asset = media.find((obj) => obj.key == data?.image?.assetId);
//         delete asset.key;

//         await Category.updateOne(
//           { _id: data?._id },
//           {
//             $set: {
//               name: data?.name,
//               image: asset,
//             },
//           },
//         );
//       } else {
//         await Category.updateOne(
//           { _id: data?._id },
//           {
//             $set: {
//               name: data?.name,
//             },
//           },
//         );
//       }
//     }

//     res.send({ status: "success", data });
//   },
// );

router.put("/topic", auth, async (req, res) => {
  const { name, subject, _id } = req.body;

  if (!name || !subject || !_id)
    return res
      .status(422)
      .send({ status: "failed", message: "Incomplete info" });

  if (req?.body?.delete == true) {
    await Topic.deleteOne({ _id });

    await Subject.updateMany(
      { topics: { $in: _id } },
      {
        $pull: {
          topics: _id,
        },
      },
    );
  } else {
    await Topic.updateOne(
      { _id },
      {
        $set: {
          name,
        },
      },
    );

    // Update subjects
    await Subject.updateMany(
      { topics: { $in: _id }, _id: { $ne: subject?._id } },
      {
        $pull: {
          topics: _id,
        },
      },
    );

    await Subject.updateOne(
      { _id: subject?._id },
      {
        $addToSet: {
          topics: _id,
        },
      },
    );
  }

  res.send({ status: "success" });
});

router.put("/question", auth, async (req, res) => {
  const userId = req.user.userId;
  const data = req.body;

  if (req?.body?.delete == true) {
    await Topic.updateMany(
      { questions: { $in: data?._id } },
      {
        $pull: {
          questions: data?._id,
        },
      },
    );
    await Question.deleteOne({ _id: data?._id });

    // FIX: also remove the deleted question from every user's qBank so it
    // doesn't leave orphaned references behind (these caused the
    // /my_questions aggregation crash).
    await User.updateMany(
      { "qBank.question": data?._id },
      { $pull: { qBank: { question: data?._id } } },
    );
  } else {
    await Question.updateOne(
      { _id: data?._id },
      {
        $set: {
          question: data?.question,
          point: data?.point,
          timer: data?.timer,
          answers: data?.answers,
          topic: data?.topic?._id,
          subject: data?.subject?._id,
          categories: data?.categories?.map((item) => item._id),
          isTheory: data?.isTheory,
        },
        $unset: { content: "" },
        $addToSet: {
          edits: userId,
        },
      },
    );

    // Update Question Topic;
    await Topic.updateMany(
      { questions: { $in: data?._id }, _id: { $ne: data?.topic?._id } },
      {
        $pull: {
          questions: data?._id,
        },
      },
    );

    await Topic.updateMany(
      { questions: { $in: data?._id } },
      {
        $addToSet: {
          questions: data?._id,
        },
      },
    );
  }

  res.send({ status: "success" });
});

// ======================
// UPDATED FETCH QUERY
//  =====================
router.post("/premium_quiz", auth, async (req, res) => {
  const reqData = req.body;
  const userId = req.user.userId;
  const { mode } = reqData; // 'solo' or 'friends'

  const QUESTION_COUNT = 25;

  try {
    const userInfo = await User.findById(userId).select("qBank quota").lean();

    if (!userInfo) {
      return res.status(422).send({
        status: "failed",
        message: "User not found!",
      });
    }

    // Validate request
    if (!reqData?.categoryId) {
      return res.status(422).send({
        status: "failed",
        message: "Category is required!",
      });
    }

    if (!reqData?.subjects || reqData.subjects.length === 0) {
      return res.status(422).send({
        status: "failed",
        message: "At least one subject is required!",
      });
    }

    if (reqData.subjects.length > 2) {
      return res.status(422).send({
        status: "failed",
        message: "Maximum of 2 subjects allowed per quiz!",
      });
    }

    // FOR SOLO MODE: Check daily limits
    // FOR MULTIPLAYER: Skip limit checks (host manages this)
    if (mode === "solo") {
      const currentQuota = userInfo.quota;

      const isNewDay = (() => {
        if (!currentQuota?.daily_update) return true;
        const last = new Date(currentQuota.daily_update);
        const now = new Date();
        return (
          last.getFullYear() !== now.getFullYear() ||
          last.getMonth() !== now.getMonth() ||
          last.getDate() !== now.getDate()
        );
      })();

      const dailyQuestionsCount = isNewDay
        ? 0
        : currentQuota.daily_questions_count || 0;

      const requestedQuestionsCount = reqData.subjects.length * QUESTION_COUNT;

      if (dailyQuestionsCount + requestedQuestionsCount > 100) {
        return res.status(429).send({
          status: "failed",
          message: `Cannot fetch quiz. You have ${
            100 - dailyQuestionsCount
          } questions remaining today.`,
          data: {
            questionsRemaining: 100 - dailyQuestionsCount,
            questionsRequested: requestedQuestionsCount,
          },
        });
      }
    }

    // Prepare query
    const subjectIds = reqData.subjects.map(
      (item) => new mongoose.Types.ObjectId(item._id),
    );

    const topicIds = [];
    reqData.subjects.forEach((subject) => {
      if (subject.topics && subject.topics.length > 0) {
        subject.topics.forEach((topic) => {
          topicIds.push(new mongoose.Types.ObjectId(topic));
        });
      }
    });

    const userQBank = (userInfo?.qBank || []).map(
      (entry) => new mongoose.Types.ObjectId(entry.question.toString()),
    );

    const categoryId = new mongoose.Types.ObjectId(reqData.categoryId);

    const matchStage = {
      categories: categoryId,
      subject: { $in: subjectIds },
      isTheory: false,
    };

    if (topicIds.length > 0) {
      matchStage.topic = { $in: topicIds };
    }

    // Fetch questions
    const questions = await Question.aggregate([
      { $match: matchStage },
      {
        $addFields: {
          hasAnswered: { $in: ["$_id", userQBank] },
          randomSeed: { $rand: {} },
        },
      },
      {
        $sort: {
          hasAnswered: 1, // Fresh questions first
          randomSeed: 1,
        },
      },
      {
        $group: {
          _id: "$subject",
          questions: { $push: "$$ROOT" },
        },
      },
      {
        $addFields: {
          questions: { $slice: ["$questions", QUESTION_COUNT] },
        },
      },
      {
        $lookup: {
          from: "subjects",
          localField: "_id",
          foreignField: "_id",
          as: "subjectDetails",
        },
      },
      { $unwind: "$subjectDetails" },
      {
        $project: {
          subject: {
            _id: "$subjectDetails._id",
            name: "$subjectDetails.name",
          },
          questions: {
            $map: {
              input: "$questions",
              as: "q",
              in: {
                _id: "$$q._id",
                question: "$$q.question",
                answers: "$$q.answers",
                timer: "$$q.timer",
                point: "$$q.point",
                subject: "$$q.subject",
                topic: "$$q.topic",
                categories: "$$q.categories",
                hasAnswered: "$$q.hasAnswered",
                isTheory: "$$q.isTheory",
                explanation: "$$q.explanation",
                explanationLatex: "$$q.explanationLatex",
                questionLatex: "$$q.questionLatex",
                isLatex: "$$q.isLatex",
                content: "$$q.content",
              },
            },
          },
        },
      },
    ]);

    // Validate results
    if (questions.length === 0) {
      return res.status(404).send({
        status: "failed",
        message: "No questions found for the selected criteria",
      });
    }

    if (questions.length !== reqData.subjects.length) {
      return res.status(404).send({
        status: "failed",
        message: "Not enough questions available for selected subjects/topics",
      });
    }

    const insufficientSubjects = questions.filter(
      (q) => q.questions.length < QUESTION_COUNT,
    );
    if (insufficientSubjects.length > 0) {
      return res.status(404).send({
        status: "failed",
        message: "Some subjects don't have enough questions",
        data: {
          insufficientSubjects: insufficientSubjects.map((s) => ({
            subjectId: s.subject._id,
            subjectName: s.subject.name,
            availableQuestions: s.questions.length,
            requiredQuestions: QUESTION_COUNT,
          })),
        },
      });
    }

    // Calculate stats (for host only)
    const stats = {
      totalQuestions: 0,
      freshQuestions: 0,
      answeredQuestions: 0,
      subjects: [],
    };

    questions.forEach((subjectData) => {
      const subjectStats = {
        subjectId: subjectData.subject._id,
        subjectName: subjectData.subject.name,
        totalQuestions: subjectData.questions.length,
        freshQuestions: 0,
        answeredQuestions: 0,
      };

      subjectData.questions.forEach((q) => {
        stats.totalQuestions++;
        if (q.hasAnswered) {
          stats.answeredQuestions++;
          subjectStats.answeredQuestions++;
        } else {
          stats.freshQuestions++;
          subjectStats.freshQuestions++;
        }
      });

      stats.subjects.push(subjectStats);
    });

    res.send({
      status: "success",
      data: questions,
      meta: {
        mode: mode || "solo",
        questionsPerSubject: QUESTION_COUNT,
        repeatedQuestionPoints: 0.2,
        stats,
        note:
          mode === "friends"
            ? "Stats shown are for host only. Each player's points will be calculated based on their individual history."
            : null,
      },
    });
  } catch (error) {
    console.error("Error fetching premium quiz:", error);
    return res.status(500).send({
      status: "failed",
      message: "Failed to fetch quiz questions",
      error: error.message,
    });
  }
});

// ==========================================
// 3. UPDATED SUBMIT_PREMIUM ENDPOINT
// ==========================================

// ==========================================
// UPDATED SUBMIT_PREMIUM ENDPOINT
// ==========================================

router.post("/submit_premium", auth, async (req, res) => {
  const userId = req.user.userId;
  const data = req.body;
  const { questions, type, sessionId, duration, retried } = data;

  const userInfo = await User.findById(userId).select(
    "accountType quota quotas points totalPoints qBank quizStats quizHistory class",
  );

  if (!userInfo) {
    return res.status(422).send({
      status: "failed",
      message: "User not found",
    });
  }

  if (userInfo.accountType !== "student") {
    return res.status(422).send({
      status: "failed",
      message: "User not authorized",
    });
  }

  try {
    const POINTS_NEW_WRONG = -2;
    const POINTS_RETRY_NOW_CORRECT = 1;
    const POINTS_RETRY_NOW_WRONG = -0.2;
    const POINTS_PREV_CORRECT_RETRY = 0;

    const qBankMap = new Map(
      (userInfo.qBank || []).map((entry) => [
        entry.question.toString(),
        { correct: entry.correct },
      ]),
    );

    let totalPoints = 0;
    const newQuestionIds = [];
    const answeredQuestionIds = [];
    const qBankUpdates = {};

    let correctAnswers = 0;
    let totalQuestions = 0;

    const studentSubjects = [];
    const questionIds = [];
    const questionData = [];
    const subjectIds = [];
    const topicIds = [];

    const subjectStatsMap = {};

    questions.forEach((quest) => {
      studentSubjects.push({
        subject: quest.subject._id,
        questions: quest.questions.map((q) => q._id),
      });

      subjectIds.push(quest.subject._id);

      const subjKey = quest.subject._id.toString();
      if (!subjectStatsMap[subjKey]) {
        subjectStatsMap[subjKey] = {
          subject: quest.subject._id,
          totalQuestions: 0,
          correctAnswers: 0,
        };
      }

      quest.questions.forEach((question) => {
        totalQuestions++;
        questionIds.push(question._id);

        const questionId = question._id.toString();
        const isCorrect = !!question.answered?.correct;
        const qBankEntry = qBankMap.get(questionId);
        const isNew = qBankEntry === undefined;
        const wasPrevCorrect = !isNew && qBankEntry.correct === true;

        subjectStatsMap[subjKey].totalQuestions++;
        if (isCorrect) {
          subjectStatsMap[subjKey].correctAnswers++;
        }

        if (isNew) {
          newQuestionIds.push(question._id);
          if (isCorrect) {
            totalPoints += question.point;
          } else {
            totalPoints += POINTS_NEW_WRONG;
          }
        } else {
          answeredQuestionIds.push(question._id);
          if (wasPrevCorrect) {
            if (isCorrect) {
              totalPoints += POINTS_PREV_CORRECT_RETRY;
            } else {
              totalPoints += POINTS_RETRY_NOW_WRONG;
            }
          } else {
            if (isCorrect) {
              totalPoints += POINTS_RETRY_NOW_CORRECT;
            } else {
              totalPoints += POINTS_RETRY_NOW_WRONG;
            }
          }
        }

        if (isCorrect) correctAnswers++;

        qBankUpdates[questionId] = isCorrect;

        questionData.push({
          question: question.question,
          answers: question.answers?.map((ans) => ({
            ...ans,
            name: ans?.name || "None",
          })),
          answered: question.answered,
          timer: question.timer,
          point: question.point,
          subject: question.subject,
          topic: question.topic,
          categories: question.categories,
        });

        if (!topicIds.includes(question.topic)) {
          topicIds.push(question.topic);
        }
      });
    });

    // ========================================
    // UPDATE QUOTA (SOLO MODE ONLY, SKIP ON RETRY)
    // Retried quizzes re-use already-counted questions,
    // so we must not deduct from the daily allowance again.
    // ========================================
    if (!retried) {
      const A_DAY = 1000 * 60 * 60 * 24;
      const A_WEEK = 1000 * 60 * 60 * 24 * 7;

      const currentQuota = userInfo.quota;
      let updatedQuota;

      if (
        currentQuota &&
        new Date() - new Date(currentQuota.daily_update) < A_DAY
      ) {
        const dailySubjects = currentQuota.daily_subjects || [];

        questions.forEach((quest) => {
          const subjId = quest.subject._id.toString();
          const existingSubj = dailySubjects.find(
            (s) => s.subject.toString() === subjId,
          );

          if (existingSubj) {
            existingSubj.questions_count += quest.questions.length;
          } else {
            dailySubjects.push({
              subject: quest.subject._id,
              questions_count: quest.questions.length,
              date: Date.now(),
            });
          }
        });

        updatedQuota = {
          last_update: Date.now(),
          daily_update: currentQuota.daily_update,
          weekly_update: currentQuota.weekly_update,
          point_per_week: totalPoints + currentQuota.point_per_week,
          subjects: currentQuota.subjects.concat(studentSubjects),
          daily_questions: currentQuota.daily_questions.concat(questionIds),
          daily_questions_count:
            (currentQuota.daily_questions_count || 0) + questionIds.length,
          daily_subjects: dailySubjects,
        };

        if (new Date() - new Date(currentQuota.weekly_update) > A_WEEK) {
          userInfo.quotas?.push(currentQuota);
          updatedQuota.weekly_update = Date.now();
          updatedQuota.point_per_week = totalPoints;
        }
      } else {
        const dailySubjects = questions.map((quest) => ({
          subject: quest.subject._id,
          questions_count: quest.questions.length,
          date: Date.now(),
        }));

        updatedQuota = {
          last_update: Date.now(),
          daily_update: Date.now(),
          weekly_update: currentQuota?.weekly_update || Date.now(),
          point_per_week: currentQuota
            ? totalPoints + currentQuota.point_per_week
            : totalPoints,
          subjects: studentSubjects,
          daily_questions: questionIds,
          daily_questions_count: questionIds.length,
          daily_subjects: dailySubjects,
        };

        if (
          currentQuota &&
          new Date() - new Date(currentQuota.weekly_update) > A_WEEK
        ) {
          userInfo.quotas?.push(currentQuota);
          updatedQuota.weekly_update = Date.now();
          updatedQuota.point_per_week = totalPoints;
        }
      }

      userInfo.quota = updatedQuota;
    }

    // ========================================
    // UPDATE USER POINTS & qBank
    // ========================================
    userInfo.points = Math.max(0, totalPoints + userInfo.points);
    userInfo.totalPoints += totalPoints;

    const existingQBankMap = new Map(
      (userInfo.qBank || []).map((entry) => [entry.question.toString(), entry]),
    );

    for (const [questionId, correct] of Object.entries(qBankUpdates)) {
      if (existingQBankMap.has(questionId)) {
        existingQBankMap.get(questionId).correct = correct;
      } else {
        userInfo.qBank.push({ question: questionId, correct });
      }
    }

    userInfo.markModified("qBank");

    // ========================================
    // UPDATE QUIZ STATS
    // ========================================
    if (!userInfo.quizStats) {
      userInfo.quizStats = {};
    }

    userInfo.quizStats.totalQuizzes =
      (userInfo.quizStats.totalQuizzes || 0) + 1;
    userInfo.quizStats.totalSoloQuizzes =
      (userInfo.quizStats.totalSoloQuizzes || 0) + 1;
    userInfo.quizStats.totalCorrectAnswers =
      (userInfo.quizStats.totalCorrectAnswers || 0) + correctAnswers;
    userInfo.quizStats.totalQuestionsAnswered =
      (userInfo.quizStats.totalQuestionsAnswered || 0) + totalQuestions;

    // ========================================
    // DASHBOARD: BUILD SUMMARY & SUBJECT BREAKDOWN
    // ========================================
    const subjectBreakdown = Object.values(subjectStatsMap).map((s) => ({
      subject: s.subject,
      totalQuestions: s.totalQuestions,
      correctAnswers: s.correctAnswers,
      accuracyRate:
        s.totalQuestions > 0
          ? parseFloat(((s.correctAnswers / s.totalQuestions) * 100).toFixed(2))
          : 0,
    }));

    const overallAccuracyRate =
      totalQuestions > 0
        ? parseFloat(((correctAnswers / totalQuestions) * 100).toFixed(2))
        : 0;

    // ========================================
    // DASHBOARD: RESOLVE SCHOOL ID
    // ========================================
    const studentSchool = await School.findOne(
      { "students.user": userId, "students.verified": true },
      { _id: 1 },
    ).lean();

    // ========================================
    // SAVE QUIZ DOCUMENT
    // ========================================
    const newQuiz = new Quiz({
      user: userId,
      mode: "solo",
      type,
      questions: questionData,
      subjects: subjectIds,
      topics: topicIds,
      sessionId: sessionId,
      school: studentSchool?._id || null,
      classLevel: userInfo.class?.level || null,
      summary: {
        totalQuestions,
        correctAnswers,
        accuracyRate: overallAccuracyRate,
        pointsEarned: totalPoints,
        duration: duration || 0,
        subjectBreakdown,
        retried: retried || false,
      },
    });

    await newQuiz.save();

    // ========================================
    // ADD TO QUIZ HISTORY
    // ========================================
    const quizSession = {
      quizId: newQuiz._id,
      sessionId: sessionId || new mongoose.Types.ObjectId().toString(),
      mode: "solo",
      type,
      pointsEarned: totalPoints,
      correctAnswers,
      totalQuestions,
      rank: null,
      isWinner: false,
      participantCount: 1,
      date: Date.now(),
    };

    if (!userInfo.quizHistory) {
      userInfo.quizHistory = [];
    }
    userInfo.quizHistory.push(quizSession);

    await userInfo.save();
    await logUserActivityDay(userId);
    await syncUserStreak(userId);

    res.send({
      status: "success",
      data: {
        pointsEarned: totalPoints,
        newQuestionsAnswered: newQuestionIds.length,
        repeatedQuestions: answeredQuestionIds.length,
        correctAnswers,
        totalQuestions,
        accuracy: overallAccuracyRate,
        dailyQuestionsRemaining:
          100 - (userInfo.quota?.daily_questions_count || 0),
        dailyQuestionsAnswered: userInfo.quota?.daily_questions_count || 0,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(422).send({
      status: "failed",
      message: "Something went wrong",
      error: err.message,
    });
  }
});

router.post("/submit_freemium", auth, async (req, res) => {
  const userId = req.user.userId;
  const data = req.body;
  const { questions, type, sessionId, duration, retried } = data;

  const userInfo = await User.findById(userId).select(
    "accountType quota quotas points totalPoints qBank quizStats quizHistory class",
  );

  if (!userInfo) {
    return res.status(422).send({
      status: "failed",
      message: "User not found",
    });
  }

  if (userInfo.accountType !== "student") {
    return res.status(422).send({
      status: "failed",
      message: "User not authorized",
    });
  }

  try {
    const POINTS_NEW_WRONG = -2;
    const POINTS_RETRY_NOW_CORRECT = 5;
    const POINTS_RETRY_NOW_WRONG = -2;
    const POINTS_PREV_CORRECT_RETRY = 5;

    const qBankMap = new Map(
      (userInfo.qBank || []).map((entry) => [
        entry.question.toString(),
        { correct: entry.correct },
      ]),
    );

    let totalPoints = 0;
    const newQuestionIds = [];
    const answeredQuestionIds = [];
    const qBankUpdates = {};

    let correctAnswers = 0;
    let totalQuestions = 0;

    const studentSubjects = [];
    const questionIds = [];
    const questionData = [];
    const subjectIds = [];
    const topicIds = [];

    const subjectStatsMap = {};

    questions.forEach((quest) => {
      studentSubjects.push({
        subject: quest.subject._id,
        questions: quest.questions.map((q) => q._id),
      });

      subjectIds.push(quest.subject._id);

      const subjKey = quest.subject._id.toString();
      if (!subjectStatsMap[subjKey]) {
        subjectStatsMap[subjKey] = {
          subject: quest.subject._id,
          totalQuestions: 0,
          correctAnswers: 0,
        };
      }

      quest.questions.forEach((question) => {
        totalQuestions++;
        questionIds.push(question._id);

        const questionId = question._id.toString();
        const isCorrect = !!question.answered?.correct;
        const qBankEntry = qBankMap.get(questionId);
        const isNew = qBankEntry === undefined;
        const wasPrevCorrect = !isNew && qBankEntry.correct === true;

        subjectStatsMap[subjKey].totalQuestions++;
        if (isCorrect) {
          subjectStatsMap[subjKey].correctAnswers++;
        }

        if (isNew) {
          newQuestionIds.push(question._id);
          if (isCorrect) {
            totalPoints += question.point;
          } else {
            totalPoints += POINTS_NEW_WRONG;
          }
        } else {
          answeredQuestionIds.push(question._id);
          if (wasPrevCorrect) {
            if (isCorrect) {
              totalPoints += POINTS_PREV_CORRECT_RETRY;
            } else {
              totalPoints += POINTS_RETRY_NOW_WRONG;
            }
          } else {
            if (isCorrect) {
              totalPoints += POINTS_RETRY_NOW_CORRECT;
            } else {
              totalPoints += POINTS_RETRY_NOW_WRONG;
            }
          }
        }

        if (isCorrect) correctAnswers++;

        qBankUpdates[questionId] = isCorrect;

        questionData.push({
          question: question.question,
          answers: question.answers?.map((ans) => ({
            ...ans,
            name: ans?.name || "None",
          })),
          answered: question.answered,
          timer: question.timer,
          point: question.point,
          subject: question.subject,
          topic: question.topic,
          categories: question.categories,
        });

        if (!topicIds.includes(question.topic)) {
          topicIds.push(question.topic);
        }
      });
    });

    // ========================================
    // UPDATE USER qBank
    // Quota was already decremented during quiz fetch.
    // On retry, skip updating quota entirely so the daily
    // freemium allowance is not consumed a second time.
    // ========================================
    if (!retried) {
      // Nothing extra to do here for freemium quota —
      // the daily count was already decremented at fetch time
      // (in /freemium_quiz). We keep this block as a clear
      // signal that retries intentionally bypass any future
      // quota logic added here.
    }

    const existingQBankMap = new Map(
      (userInfo.qBank || []).map((entry) => [entry.question.toString(), entry]),
    );

    for (const [questionId, correct] of Object.entries(qBankUpdates)) {
      if (existingQBankMap.has(questionId)) {
        existingQBankMap.get(questionId).correct = correct;
      } else {
        userInfo.qBank.push({ question: questionId, correct });
      }
    }

    userInfo.markModified("qBank");

    // ========================================
    // UPDATE USER POINTS
    // Freemium: only totalPoints is updated (not spendable `points`)
    // ========================================
    userInfo.totalPoints = (userInfo.totalPoints || 0) + totalPoints;

    // ========================================
    // UPDATE QUIZ STATS
    // ========================================
    if (!userInfo.quizStats) {
      userInfo.quizStats = {};
    }

    const qs = userInfo.quizStats;

    qs.totalQuizzes = (qs.totalQuizzes || 0) + 1;
    qs.totalFreemiumQuizzes = (qs.totalFreemiumQuizzes || 0) + 1;
    qs.totalCorrectAnswers = (qs.totalCorrectAnswers || 0) + correctAnswers;
    qs.totalQuestionsAnswered =
      (qs.totalQuestionsAnswered || 0) + totalQuestions;

    qs.accuracyRate =
      qs.totalQuestionsAnswered > 0
        ? parseFloat(
            (
              (qs.totalCorrectAnswers / qs.totalQuestionsAnswered) *
              100
            ).toFixed(2),
          )
        : 0;

    if (totalPoints > (qs.bestScore?.points || 0)) {
      qs.bestScore = {
        points: totalPoints,
        quizId: null,
        sessionId: sessionId || null,
        date: new Date(),
      };
    }

    if (
      duration &&
      (!qs.fastestCompletion?.duration ||
        duration < qs.fastestCompletion.duration)
    ) {
      qs.fastestCompletion = {
        duration,
        quizId: null,
        date: new Date(),
      };
    }

    qs.lastQuizDate = new Date();

    userInfo.markModified("quizStats");

    // ========================================
    // DASHBOARD: BUILD SUMMARY & SUBJECT BREAKDOWN
    // ========================================
    const subjectBreakdown = Object.values(subjectStatsMap).map((s) => ({
      subject: s.subject,
      totalQuestions: s.totalQuestions,
      correctAnswers: s.correctAnswers,
      accuracyRate:
        s.totalQuestions > 0
          ? parseFloat(((s.correctAnswers / s.totalQuestions) * 100).toFixed(2))
          : 0,
    }));

    const overallAccuracyRate =
      totalQuestions > 0
        ? parseFloat(((correctAnswers / totalQuestions) * 100).toFixed(2))
        : 0;

    // ========================================
    // DASHBOARD: RESOLVE SCHOOL ID
    // ========================================
    const studentSchool = await School.findOne(
      { "students.user": userId, "students.verified": true },
      { _id: 1 },
    ).lean();

    // ========================================
    // SAVE QUIZ DOCUMENT
    // ========================================
    const newQuiz = new Quiz({
      user: userId,
      mode: "solo",
      type: "freemium",
      questions: questionData,
      subjects: subjectIds,
      topics: topicIds,
      sessionId: sessionId,
      school: studentSchool?._id || null,
      classLevel: userInfo.class?.level || null,
      summary: {
        totalQuestions,
        correctAnswers,
        accuracyRate: overallAccuracyRate,
        pointsEarned: totalPoints,
        duration: duration || 0,
        subjectBreakdown,
        retried: retried || false,
      },
    });

    await newQuiz.save();

    // Back-fill quizId into bestScore / fastestCompletion if they were just set
    let statsDirty = false;

    if (
      userInfo.quizStats.bestScore?.quizId === null &&
      userInfo.quizStats.bestScore?.sessionId === (sessionId || null)
    ) {
      userInfo.quizStats.bestScore.quizId = newQuiz._id;
      statsDirty = true;
    }

    if (
      userInfo.quizStats.fastestCompletion?.quizId === null &&
      duration &&
      userInfo.quizStats.fastestCompletion?.duration === duration
    ) {
      userInfo.quizStats.fastestCompletion.quizId = newQuiz._id;
      statsDirty = true;
    }

    if (statsDirty) {
      userInfo.markModified("quizStats");
    }

    // ========================================
    // ADD TO QUIZ HISTORY
    // ========================================
    if (!userInfo.quizHistory) {
      userInfo.quizHistory = [];
    }

    userInfo.quizHistory.push({
      quizId: newQuiz._id,
      sessionId: sessionId || new mongoose.Types.ObjectId().toString(),
      mode: "solo",
      type: "freemium",
      pointsEarned: totalPoints,
      correctAnswers,
      totalQuestions,
      rank: null,
      isWinner: false,
      participantCount: 1,
      date: Date.now(),
    });

    await userInfo.save();
    await logUserActivityDay(userId);
    await syncUserStreak(userId);

    res.send({
      status: "success",
      data: {
        pointsEarned: totalPoints,
        newQuestionsAnswered: newQuestionIds.length,
        repeatedQuestions: answeredQuestionIds.length,
        correctAnswers,
        totalQuestions,
        accuracy: overallAccuracyRate,
      },
    });
  } catch (err) {
    console.error(err);
    return res.status(422).send({
      status: "failed",
      message: "Something went wrong",
      error: err.message,
    });
  }
});

/**
 * POST /instance/freemium_quiz
 *
 * Fetches 15 random questions for freemium users.
 *
 * Body:
 *   categoryId  – ObjectId  (required)
 *   subjectId   – ObjectId  (required)
 *   topicId     – ObjectId  (required)
 *
 * Behaviour:
 *   • Hard cap of 15 questions per day (tracked on user.quota.freemium_daily_count)
 *   • Prioritises questions the user has NOT answered before
 *   • Returns a single qBank array compatible with QuestionDisplay / FreemiumQuizZone
 */
router.post("/freemium_quiz", auth, async (req, res) => {
  const { categoryId, subjectId, topicId } = req.body;
  const userId = req.user.userId;

  const FREEMIUM_QUESTION_COUNT = 15;
  const A_DAY = 1000 * 60 * 60 * 24;

  try {
    // ── 1. Load user quota ──────────────────────────────────────────────────
    const userInfo = await User.findById(userId).select("qBank quota").lean();

    if (!userInfo) {
      return res
        .status(422)
        .send({ status: "failed", message: "User not found!" });
    }

    // ── 2. Validate inputs ──────────────────────────────────────────────────
    if (!categoryId || !subjectId || !topicId) {
      return res.status(422).send({
        status: "failed",
        message: "categoryId, subjectId and topicId are all required.",
      });
    }

    // ── 3. Daily quota check ────────────────────────────────────────────────
    const quota = userInfo.quota || {};

    const isNewDay = (() => {
      if (!quota.freemium_update) return true;
      const last = new Date(quota.freemium_update);
      const now = new Date();
      return (
        last.getFullYear() !== now.getFullYear() ||
        last.getMonth() !== now.getMonth() ||
        last.getDate() !== now.getDate()
      );
    })();

    const usedToday = isNewDay ? 0 : quota.freemium_daily_count || 0;

    if (usedToday >= FREEMIUM_QUESTION_COUNT) {
      return res.status(429).send({
        status: "failed",
        message:
          "You've used your free 15 questions for today. Come back tomorrow! 🌅",
        data: {
          questionsRemaining: 0,
          resetsAt: (() => {
            const tomorrow = new Date();
            tomorrow.setDate(tomorrow.getDate() + 1);
            tomorrow.setHours(0, 0, 0, 0);
            return tomorrow.toISOString();
          })(),
        },
      });
    }

    // ── 4. Build query IDs ──────────────────────────────────────────────────
    const catObjId = new mongoose.Types.ObjectId(categoryId);
    const subjObjId = new mongoose.Types.ObjectId(subjectId);
    const topicObjId = new mongoose.Types.ObjectId(topicId);

    // Questions this user has already answered (used to deprioritise)
    const userQBank = (userInfo.qBank || []).map(
      (e) => new mongoose.Types.ObjectId(e.question.toString()),
    );

    // ── 5. Aggregate 15 random questions ───────────────────────────────────
    const questions = await Question.aggregate([
      {
        $match: {
          categories: catObjId,
          subject: subjObjId,
          topic: topicObjId,
          isTheory: false,
        },
      },
      {
        $addFields: {
          hasAnswered: { $in: ["$_id", userQBank] },
          randomSeed: { $rand: {} },
        },
      },
      {
        $sort: {
          hasAnswered: 1, // Fresh questions first
          randomSeed: 1,
        },
      },
      { $limit: FREEMIUM_QUESTION_COUNT },
      {
        $lookup: {
          from: "subjects",
          localField: "subject",
          foreignField: "_id",
          as: "subjectData",
        },
      },
      { $unwind: "$subjectData" },
      {
        $lookup: {
          from: "topics",
          localField: "topic",
          foreignField: "_id",
          as: "topicData",
        },
      },
      { $unwind: "$topicData" },
      {
        $project: {
          _id: 1,
          question: 1,
          questionLatex: 1,
          isLatex: 1,
          answers: 1,
          explanation: 1,
          explanationLatex: 1,
          point: 1,
          timer: 1,
          image: 1,
          isTheory: 1,
          content: 1,
          hasAnswered: 1,
          subject: {
            _id: "$subjectData._id",
            name: "$subjectData.name",
          },
          topic: {
            _id: "$topicData._id",
            name: "$topicData.name",
          },
        },
      },
    ]);

    if (questions.length === 0) {
      return res.status(404).send({
        status: "failed",
        message:
          "No questions found for this topic yet. Try a different one! 📚",
      });
    }

    // ── 6. Wrap into qBank format (same shape as premium_quiz) ─────────────
    //    QuestionDisplay expects: [{ subject: { _id, name }, questions: [...] }]
    const subjectName = questions[0]?.subject?.name ?? "Questions";
    const qBank = [
      {
        subject: questions[0].subject,
        questions: questions.map(({ subjectData, topicData, ...q }) => q),
      },
    ];

    // ── 7. Update daily quota ───────────────────────────────────────────────
    const newCount = usedToday + questions.length;
    await User.findByIdAndUpdate(userId, {
      $set: {
        "quota.freemium_daily_count": newCount,
        "quota.freemium_update": isNewDay
          ? quota.freemium_update
          : new Date().toISOString(),
      },
    });

    // ── 8. Respond ──────────────────────────────────────────────────────────
    return res.send({
      status: "success",
      data: qBank,
      meta: {
        totalQuestions: questions.length,
        questionsRemaining: Math.max(0, FREEMIUM_QUESTION_COUNT - newCount),
        subjectName,
      },
    });
  } catch (err) {
    console.error("freemium_quiz error:", err);
    return res.status(500).send({
      status: "failed",
      message: "Something went wrong. Please try again.",
    });
  }
});
/**
 * POST /api/questions/generate-explanations
 * Body (optional):
 * {
 *   "limit": 10
 * }
 */

router.post("/generate-explanations", async (req, res) => {
  const limit = Math.min(Number(req.body.limit) || 5, 5); // stay within free tier

  try {
    const questions = await Question.find({
      explanation: { $exists: false },
    }).limit(limit);

    if (!questions.length) {
      return res.json({
        success: true,
        updated: 0,
        message: "No questions pending explanation",
      });
    }

    let updated = 0;
    const errors = [];

    for (const question of questions) {
      try {
        const correctAnswers = question.answers.filter((a) => a.correct);
        if (correctAnswers.length !== 1) continue;

        const prompt = `
          You are an expert exam tutor.

          Explain the correct answer and briefly explain why the other options are incorrect.

          Rules:
          - Use plain text only
          - Do NOT use markdown
          - Do NOT use asterisks, bullet points, or headings
          - Do NOT use bold or italics
          - Do NOT add extra information.
          - Keep explanations concise and student-friendly

          Question:
          ${question.question}

          Options:
          ${question.answers.map((a) => `- ${a.name}`).join("\n")}
          `;

        const result = await ai.models.generateContent({
          model: "gemini-2.5-flash",
          contents: prompt,
        });

        const text = result.text?.trim();

        // Detect quota or empty response
        if (!text || text.includes("Quota exceeded")) {
          errors.push({
            questionId: question._id,
            error: "Rate limit reached",
          });
          break; // stop processing further
        }

        question.explanation = text;
        await question.save();
        updated++;
      } catch (err) {
        errors.push({
          questionId: question._id,
          error: err.message,
        });
      }
    }

    res.json({
      success: true,
      processed: questions.length,
      updated,
      errors,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message,
    });
  }
});

function sanitizeText(text) {
  return text.replace(/\*\*/g, "").replace(/\*/g, "").trim();
}

function buildPrompt(question) {
  return `
You are an expert exam tutor.

Explain the correct answer and briefly explain why the other options are incorrect.

Rules:
- Use plain text only
- Use proper line breaks and spacing
- Use proper line breaks also for the options
- Do not use markdown
- Do not use bullet points
- Do not use asterisks or formatting
- Use proper mathematical notation where necessary
- Keep explanations concise and student-friendly

Question:
${question.question}

Options:
${question.answers.map((a) => `- ${a.name}`).join("\n")}
`;
}

router.post("/generate-explanations-groq", async (req, res) => {
  const limit = Math.min(Number(req.body.limit) || 30, 200);

  try {
    const questions = await Question.find({
      explanation: { $exists: false },
    }).limit(limit);

    if (!questions.length) {
      return res.json({
        success: true,
        updated: 0,
        message: "No questions pending explanation",
      });
    }

    let updated = 0;
    const errors = [];

    for (const question of questions) {
      try {
        if (!question.answers || question.answers.length < 2) continue;

        const correctAnswers = question.answers.filter((a) => a.correct);
        if (correctAnswers.length !== 1) continue;

        const completion = await groq.chat.completions.create({
          model: "llama-3.3-70b-versatile",
          messages: [
            {
              role: "user",
              content: buildPrompt(question),
            },
          ],
          temperature: 0.3,
        });

        const text = completion.choices[0]?.message?.content;

        if (!text) {
          errors.push({
            questionId: question._id,
            error: "Empty response from Groq",
          });
          continue;
        }

        question.explanation = sanitizeText(text);
        await question.save();
        updated++;
      } catch (err) {
        errors.push({
          questionId: question._id,
          error: err.message,
        });
      }
    }

    res.json({
      success: true,
      processed: questions.length,
      updated,
      errors,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message,
    });
  }
});

router.post("/verify-explanations-ai-batch", async (req, res) => {
  const batchSize = 50; // Process 50 at a time
  let skip = req?.body?.skip || 0;
  let totalProcessed = 0;
  let allMismatches = [];
  let allErrors = [];
  let batchResults = [];
  let rateLimitHit = false;

  try {
    // Get total count first
    const totalCount = await Question.countDocuments({
      explanation: { $exists: true, $ne: null, $ne: "" },
    });

    // Process in batches
    while (skip < totalCount && !rateLimitHit) {
      const batchStartTime = Date.now();
      let batchMismatches = [];
      let batchErrors = [];
      let batchProcessed = 0;

      const questions = await Question.find({
        explanation: { $exists: true, $ne: null, $ne: "" },
      })
        .skip(skip)
        .limit(batchSize);

      if (questions.length === 0) break;

      console.log(
        `Processing batch: ${skip + 1} to ${skip + questions.length}`,
      );

      for (const question of questions) {
        try {
          const correctAnswer = question.answers.find((a) => a.correct);
          if (!correctAnswer) {
            batchProcessed++;
            totalProcessed++;
            continue;
          }

          const verificationPrompt = `
Analyze this exam question and its explanation.

Question: ${question.question}

Options:
${question.answers.map((a, idx) => `${String.fromCharCode(65 + idx)}. ${a.name}`).join("\n")}

Explanation:
${question.explanation}

Which option does the explanation identify as correct? Respond in this exact JSON format:
{
  "identifiedCorrectAnswer": "the full text of the answer the explanation says is correct",
  "confidence": "high|medium|low",
  "reasoning": "brief explanation of your determination"
}
`;

          const completion = await groq.chat.completions.create({
            model: "llama-3.3-70b-versatile",
            messages: [
              {
                role: "user",
                content: verificationPrompt,
              },
            ],
            temperature: 0.1,
          });

          const responseText = completion.choices[0]?.message?.content?.trim();

          const jsonMatch = responseText.match(/\{[\s\S]*\}/);
          if (!jsonMatch) {
            const error = {
              questionId: question._id,
              error: "Could not parse AI response",
            };
            batchErrors.push(error);
            allErrors.push(error);
            batchProcessed++;
            totalProcessed++;
            continue;
          }

          const analysis = JSON.parse(jsonMatch[0]);

          const identifiedAnswer = analysis.identifiedCorrectAnswer
            .toLowerCase()
            .trim();
          const markedAnswer = correctAnswer.name.toLowerCase().trim();

          const isMatch =
            identifiedAnswer.includes(markedAnswer) ||
            markedAnswer.includes(identifiedAnswer) ||
            identifiedAnswer === markedAnswer;

          if (!isMatch) {
            const mismatch = {
              _id: question._id,
              question: question.question,
              markedCorrect: correctAnswer.name,
              explanationSaysCorrect: analysis.identifiedCorrectAnswer,
              confidence: analysis.confidence,
              reasoning: analysis.reasoning,
              allAnswers: question.answers.map((a) => ({
                text: a.name,
                isCorrect: a.correct,
              })),
              explanation: question.explanation,
            };
            batchMismatches.push(mismatch);
            allMismatches.push(mismatch);
          }

          batchProcessed++;
          totalProcessed++;
        } catch (err) {
          // Check for rate limit errors
          const isRateLimit =
            err.message?.toLowerCase().includes("rate limit") ||
            err.message?.toLowerCase().includes("quota") ||
            err.message?.toLowerCase().includes("429") ||
            err.status === 429;

          const error = {
            questionId: question._id,
            error: err.message,
            isRateLimit: isRateLimit,
          };

          batchErrors.push(error);
          allErrors.push(error);

          if (isRateLimit) {
            console.log("Rate limit hit! Stopping batch processing.");
            rateLimitHit = true;
            break;
          }

          batchProcessed++;
          totalProcessed++;
        }
      }

      const batchEndTime = Date.now();
      const batchDuration = ((batchEndTime - batchStartTime) / 1000).toFixed(2);

      // Record batch results
      const batchResult = {
        batchNumber: Math.floor(skip / batchSize) + 1,
        range: `${skip + 1}-${skip + batchProcessed}`,
        processed: batchProcessed,
        mismatches: batchMismatches.length,
        errors: batchErrors.length,
        duration: `${batchDuration}s`,
        mismatchIds: batchMismatches.map((m) => m._id),
      };

      batchResults.push(batchResult);

      console.log(
        `Batch ${batchResult.batchNumber} complete: ` +
          `${batchProcessed} processed, ` +
          `${batchMismatches.length} mismatches, ` +
          `${batchErrors.length} errors, ` +
          `${batchDuration}s`,
      );

      skip += batchSize;

      // Don't delay if we hit rate limit
      if (!rateLimitHit) {
        // Optional: Add a small delay to avoid rate limiting
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    const response = {
      success: true,
      completed: !rateLimitHit,
      totalQuestions: totalCount,
      totalProcessed: totalProcessed,
      remaining: totalCount - totalProcessed,
      mismatchesFound: allMismatches.length,
      errorsFound: allErrors.length,
      batchResults: batchResults,
      mismatches: allMismatches,
      errors: allErrors,
    };

    if (rateLimitHit) {
      response.message =
        "Processing stopped due to rate limit. Resume by calling with skip=" +
        skip;
      response.resumeFrom = skip;
    }

    res.json(response);
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message,
      partialResults: {
        processed: totalProcessed,
        mismatches: allMismatches.length,
        errors: allErrors.length,
        batchResults: batchResults,
        resumeFrom: skip,
      },
    });
  }
});

router.get("/ai_ques", async (req, res) => {
  // await Question.updateMany({}, { $unset: { explanation: "" } });

  const questions = await Question.find({
    explanation: { $exists: true },
  }).countDocuments();

  res.send({ questions });
});

function safeJsonParse(text) {
  if (!text) return null;

  try {
    // Strip markdown code fences
    let cleaned = text.trim();
    cleaned = cleaned
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/, "")
      .trim();

    // Extract JSON object if surrounded by extra text
    const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      cleaned = jsonMatch[0];
    }

    return JSON.parse(cleaned);
  } catch (err) {
    console.error("[safeJsonParse] Failed to parse:", text?.slice(0, 500));
    return null;
  }
}

function buildLatexPrompt(question) {
  const answers = question.answers
    .map((a, i) => `${i + 1}. ${a.name}`)
    .join("\n");

  return `You are a LaTeX formatting API. Your ONLY job is to return a single valid JSON object — nothing else.

STRICT RULES:
- Return ONLY a raw JSON object. No markdown. No code fences. No explanation. No preamble.
- First character of your response must be "{". Last character must be "}".
- For math expressions, use LaTeX syntax: \\frac{a}{b}, \\sqrt{x}, x^2, etc.
- Do NOT wrap any math in dollar signs ($) or \\(...\\) — return the raw LaTeX string only.
- Keep plain English text exactly as-is. Only convert math symbols/expressions to LaTeX.
- If there is no math, set containsMath to false and return the text unchanged.

REQUIRED JSON STRUCTURE (return exactly this shape):
{
  "questionLatex": "<question text with math in raw LaTeX>",
  "containsMath": true or false,
  "explanationLatex": "<explanation text with math in raw LaTeX>",
  "answers": [
    { "latex": "<answer text>", "containsMath": true or false },
    { "latex": "<answer text>", "containsMath": true or false },
    { "latex": "<answer text>", "containsMath": true or false },
    { "latex": "<answer text>", "containsMath": true or false }
  ]
}

The answers array MUST have exactly ${question.answers.length} items, in the same order as provided.

---

QUESTION:
${question.question}

OPTIONS (${question.answers.length} total):
${answers}

EXPLANATION:
${question.explanation || "None"}

---

Respond with ONLY the JSON object. Start your response with "{".`;
}

async function callGroq(prompt) {
  const completion = await groq.chat.completions.create({
    model: "llama-3.3-70b-versatile",
    messages: [
      {
        role: "system",
        content:
          "You are a JSON API. You only output raw valid JSON. Never use markdown, code fences, or any explanation.",
      },
      { role: "user", content: prompt },
    ],
    temperature: 0.1,
    response_format: { type: "json_object" }, // Groq supports this
  });

  return completion.choices[0]?.message?.content ?? null;
}

async function callGemini(prompt) {
  const result = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: prompt,
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
    },
  });

  return result.text ?? null;
}

async function getAiResponse(prompt) {
  // 1. Try Groq first
  try {
    const response = await callGroq(prompt);
    if (response) {
      console.log("[AI] Groq responded");
      return response;
    }
  } catch (err) {
    const isRateLimit =
      err.status === 429 ||
      err.message?.toLowerCase().includes("rate") ||
      err.message?.toLowerCase().includes("quota");

    if (isRateLimit) {
      console.warn("[AI] Groq rate limited, falling back to Gemini...");
    } else {
      console.error("[AI] Groq error:", err.message);
      throw err; // Non-rate-limit errors should bubble up
    }
  }

  // 2. Fallback to Gemini
  console.log("[AI] Using Gemini fallback");
  return await callGemini(prompt);
}

router.post("/generate-latex", async (req, res) => {
  const limit = Math.min(Number(req.body.limit) || 20, 100);

  try {
    const questions = await Question.find({
      subject: "678d60356345f9e35e705ed4",
      $or: [{ questionLatex: { $exists: false } }, { questionLatex: "" }],
    }).limit(limit);

    if (!questions.length) {
      return res.json({
        success: true,
        updated: 0,
        message: "No questions pending LaTeX generation",
      });
    }

    let updated = 0;
    const errors = [];

    for (const question of questions) {
      try {
        const prompt = buildLatexPrompt(question);
        const aiResponse = await getAiResponse(prompt);

        if (!aiResponse) {
          errors.push({ questionId: question._id, error: "Empty AI response" });
          continue;
        }

        const parsed = safeJsonParse(aiResponse);

        if (!parsed) {
          console.error(
            `[Question ${question._id}] Could not parse JSON. Raw response:\n`,
            aiResponse?.slice(0, 1000),
          );
          errors.push({
            questionId: question._id,
            error: "AI returned invalid JSON",
            rawResponse: aiResponse?.slice(0, 500),
          });
          continue;
        }

        if (!parsed.questionLatex) {
          errors.push({
            questionId: question._id,
            error: "Parsed JSON is missing questionLatex field",
            parsed,
          });
          continue;
        }

        if (
          !Array.isArray(parsed.answers) ||
          parsed.answers.length !== question.answers.length
        ) {
          errors.push({
            questionId: question._id,
            error: `answers array length mismatch: expected ${question.answers.length}, got ${parsed.answers?.length}`,
          });
          continue;
        }

        // Apply LaTeX to question
        question.questionLatex = parsed.questionLatex;
        question.isLatex = parsed.containsMath ?? false;

        // Apply LaTeX to explanation
        if (question.explanation) {
          question.explanationLatex =
            parsed.explanationLatex || question.explanation;
        }

        // Apply LaTeX to answers
        question.answers = question.answers.map((ans, index) => ({
          ...ans.toObject(),
          latex: parsed.answers[index]?.latex || ans.name,
          isLatex: parsed.answers[index]?.containsMath ?? false,
        }));

        await question.save();
        updated++;
        console.log(`[✓] Updated question ${question._id}`);
      } catch (err) {
        console.error(`[✗] Error on question ${question._id}:`, err.message);
        errors.push({ questionId: question._id, error: err.message });
      }
    }

    res.json({
      success: true,
      processed: questions.length,
      updated,
      errors,
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/reset-latex", async (req, res) => {
  try {
    const limit = parseInt(req.body.limit) || 100;

    const questions = await Question.find({
      subject: "678d60356345f9e35e705ed4",
      $or: [
        { questionLatex: { $exists: true } },
        { explanationLatex: { $exists: true } },
        { "answers.latex": { $exists: true } },
      ],
    })
      .limit(limit)
      .select("_id");

    const updated = await Question.updateMany(
      { _id: { $in: questions.map((q) => q._id) } },
      {
        $unset: {
          questionLatex: "",
          explanationLatex: "",
          "answers.$[].latex": "",
        },
        $set: {
          isLatex: false,
          "answers.$[].isLatex": false,
        },
      },
    );

    res.json({
      success: true,
      matched: updated.matchedCount,
      modified: updated.modifiedCount,
    });
  } catch (err) {
    res.status(500).json({
      success: false,
      error: err.message,
    });
  }
});

// router.get("/mod_data", async (req, res) => {
//   await Question.updateMany(
//     { topic: "69656935513e4e01dc60d94a", subject: "678d60356345f9e35e705ed8" },
//     {
//       $set: {
//         user: "68c08834856d0d53ca1923a1",
//       },
//     },
//   );

//   res.send({ status: "success" });
// });

module.exports = router;
