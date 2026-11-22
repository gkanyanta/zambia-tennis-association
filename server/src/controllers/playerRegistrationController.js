import PlayerRegistration from '../models/PlayerRegistration.js';
import User from '../models/User.js';
import MembershipType from '../models/MembershipType.js';
import MembershipSubscription from '../models/MembershipSubscription.js';
import Transaction from '../models/Transaction.js';
import { generateNextZPIN } from '../utils/generateZPIN.js';
import { generateReceipt } from '../utils/generateReceipt.js';
import sendEmail from '../utils/sendEmail.js';
import { enqueuePlayer } from '../services/wtn/syncWorker.js';

const LENCO_PUBLIC_KEY = process.env.LENCO_PUBLIC_KEY;

// Helper: calculate age from DOB
const calculateAge = (dob) => {
  const birthDate = new Date(dob);
  const today = new Date();
  return Math.floor((today.getTime() - birthDate.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
};

// Helper: determine membership type from age + international + senior-
// eligibility opt-in for juniors. International rate is flat K500; juniors
// who want to enter senior-category tournaments pay K250 (zpin_junior_senior).
const determineMembershipType = async (age, isInternational, wantsSeniorEligibility = false, dateOfBirth = null) => {
  if (isInternational) {
    const mt = await MembershipType.findOne({ code: 'zpin_international', isActive: true });
    return mt || { code: 'zpin_international', name: 'International ZPIN', amount: 500 };
  }
  if (age < 18) {
    if (wantsSeniorEligibility) {
      const tennisAge = dateOfBirth
        ? new Date().getFullYear() - new Date(dateOfBirth).getFullYear()
        : null;
      if (tennisAge !== null && tennisAge >= 14) {
        const upgraded = await MembershipType.findOne({ code: 'zpin_junior_senior', isActive: true });
        if (upgraded) return upgraded;
      }
    }
    const mt = await MembershipType.findOne({ code: 'zpin_junior', isActive: true });
    return mt || { code: 'zpin_junior', name: 'Junior ZPIN', amount: 100 };
  }
  const mt = await MembershipType.findOne({ code: 'zpin_senior', isActive: true });
  return mt || { code: 'zpin_senior', name: 'Senior ZPIN', amount: 250 };
};

// Helper: generate payment reference
const generateReference = (prefix = 'REG') => {
  const timestamp = Date.now();
  const random = Math.random().toString(36).substring(2, 8).toUpperCase();
  return `${prefix}-${timestamp}-${random}`;
};

// ==================== PUBLIC ENDPOINTS ====================

// Helper: build a case-insensitive exact-match regex anchored to start/end.
// Escapes regex metacharacters in user-supplied names.
const exactNameRegex = (name) => {
  const escaped = String(name).trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}$`, 'i');
};

const sameDay = (a, b) => {
  if (!a || !b) return null;
  const da = new Date(a);
  const db = new Date(b);
  if (isNaN(da.getTime()) || isNaN(db.getTime())) return null;
  return (
    da.getUTCFullYear() === db.getUTCFullYear() &&
    da.getUTCMonth() === db.getUTCMonth() &&
    da.getUTCDate() === db.getUTCDate()
  );
};

// @desc    Look up existing player records that match a name (and optional DOB)
//          before creating a new PlayerRegistration. Used by the public ZPIN
//          payment search so an existing player is steered to renewal rather
//          than a duplicate registration.
// @route   POST /api/player-registration/check-duplicate
// @access  Public
export const checkDuplicate = async (req, res) => {
  try {
    const { firstName, lastName, dateOfBirth } = req.body;

    if (!firstName || !lastName) {
      return res.status(400).json({
        success: false,
        message: 'firstName and lastName are required'
      });
    }

    const fnRegex = exactNameRegex(firstName);
    const lnRegex = exactNameRegex(lastName);
    const currentYear = MembershipSubscription.getCurrentYear();

    // Existing User accounts (the renewal candidates).
    const userMatches = await User.find({
      firstName: fnRegex,
      lastName: lnRegex,
      role: 'player'
    })
      .select('firstName lastName zpin dateOfBirth gender club isInternational membershipStatus')
      .lean();

    // In-flight registrations awaiting payment or admin approval — don't let
    // the same person submit twice.
    const registrationMatches = await PlayerRegistration.find({
      firstName: fnRegex,
      lastName: lnRegex,
      status: { $in: ['pending_payment', 'pending_approval'] }
    })
      .select('referenceNumber firstName lastName dateOfBirth status createdAt')
      .lean();

    // Enrich users with subscription state and membership type so the
    // client can drop them straight into the existing bulk-payment basket.
    const enriched = await Promise.all(userMatches.map(async (u) => {
      const activeSub = await MembershipSubscription.findOne({
        entityId: u._id,
        entityType: 'player',
        year: currentYear,
        status: 'active'
      }).lean();

      const age = u.dateOfBirth
        ? Math.floor((Date.now() - new Date(u.dateOfBirth).getTime()) / (365.25 * 24 * 60 * 60 * 1000))
        : null;

      const mt = age !== null
        ? await determineMembershipType(age, u.isInternational)
        : null;

      // DOB match flag — strong tiebreaker when many people share a name.
      const dobMatches = dateOfBirth ? sameDay(dateOfBirth, u.dateOfBirth) : null;

      return {
        _id: u._id,
        firstName: u.firstName,
        lastName: u.lastName,
        fullName: `${u.firstName || ''} ${u.lastName || ''}`.trim(),
        zpin: activeSub ? u.zpin : null,
        dateOfBirth: u.dateOfBirth,
        age,
        gender: u.gender || null,
        club: u.club || null,
        isInternational: !!u.isInternational,
        membershipType: mt
          ? { _id: mt._id, name: mt.name, code: mt.code, amount: mt.amount }
          : null,
        hasActiveSubscription: !!activeSub,
        subscriptionExpiry: activeSub?.endDate || null,
        dobMatches
      };
    }));

    res.status(200).json({
      success: true,
      data: {
        userMatches: enriched,
        registrationMatches: registrationMatches.map((r) => ({
          referenceNumber: r.referenceNumber,
          firstName: r.firstName,
          lastName: r.lastName,
          dateOfBirth: r.dateOfBirth,
          status: r.status,
          createdAt: r.createdAt
        }))
      }
    });
  } catch (error) {
    console.error('Check duplicate registration error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to check for duplicates'
    });
  }
};

// @desc    Submit registration (pay later)
// @route   POST /api/player-registration/submit
// @access  Public
export const submitRegistration = async (req, res) => {
  try {
    const {
      firstName, lastName, dateOfBirth, gender, phone, email, club,
      isInternational, parentGuardianName, parentGuardianPhone,
      parentGuardianEmail, proofOfAgeDocument, wantsSeniorEligibility,
      nationalityCode, wtnOptedOut
    } = req.body;

    // Validate required fields
    if (!firstName || !lastName || !dateOfBirth || !gender || !phone) {
      return res.status(400).json({
        success: false,
        message: 'Please provide all required fields: firstName, lastName, dateOfBirth, gender, phone'
      });
    }

    const age = calculateAge(dateOfBirth);

    // Validate junior requirements
    if (age < 18) {
      if (!parentGuardianName || !parentGuardianPhone) {
        return res.status(400).json({
          success: false,
          message: 'Parent/guardian name and phone are required for players under 18'
        });
      }
      if (!proofOfAgeDocument || !proofOfAgeDocument.url) {
        return res.status(400).json({
          success: false,
          message: 'Proof of age document is required for players under 18'
        });
      }
    }

    // Determine membership type and amount
    const membershipType = await determineMembershipType(age, isInternational, !!wantsSeniorEligibility, dateOfBirth);

    const registration = new PlayerRegistration({
      firstName,
      lastName,
      dateOfBirth,
      gender,
      phone,
      email,
      club,
      isInternational: isInternational || false,
      nationalityCode: isInternational ? (nationalityCode || undefined) : 'ZMB',
      wtnOptedOut: !!wtnOptedOut,
      parentGuardianName,
      parentGuardianPhone,
      parentGuardianEmail,
      proofOfAgeDocument: age < 18 ? proofOfAgeDocument : undefined,
      status: 'pending_payment',
      membershipTypeCode: membershipType.code,
      membershipTypeName: membershipType.name,
      membershipTypeAmount: membershipType.amount,
      paymentAmount: membershipType.amount
    });

    await registration.save();

    res.status(201).json({
      success: true,
      message: 'Registration submitted successfully. Please complete payment to proceed.',
      data: {
        referenceNumber: registration.referenceNumber,
        amount: membershipType.amount,
        membershipType: membershipType.name,
        status: registration.status
      }
    });
  } catch (error) {
    console.error('Submit registration error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to submit registration'
    });
  }
};

// @desc    Submit registration and pay now
// @route   POST /api/player-registration/submit-and-pay
// @access  Public
export const submitAndPay = async (req, res) => {
  try {
    const {
      firstName, lastName, dateOfBirth, gender, phone, email, club,
      isInternational, parentGuardianName, parentGuardianPhone,
      parentGuardianEmail, proofOfAgeDocument, wantsSeniorEligibility,
      nationalityCode, wtnOptedOut
    } = req.body;

    // Validate required fields
    if (!firstName || !lastName || !dateOfBirth || !gender || !phone) {
      return res.status(400).json({
        success: false,
        message: 'Please provide all required fields: firstName, lastName, dateOfBirth, gender, phone'
      });
    }

    if (!email) {
      return res.status(400).json({
        success: false,
        message: 'Email is required for online payment'
      });
    }

    const age = calculateAge(dateOfBirth);

    // Validate junior requirements
    if (age < 18) {
      if (!parentGuardianName || !parentGuardianPhone) {
        return res.status(400).json({
          success: false,
          message: 'Parent/guardian name and phone are required for players under 18'
        });
      }
      if (!proofOfAgeDocument || !proofOfAgeDocument.url) {
        return res.status(400).json({
          success: false,
          message: 'Proof of age document is required for players under 18'
        });
      }
    }

    // Determine membership type and amount
    const membershipType = await determineMembershipType(age, isInternational, !!wantsSeniorEligibility, dateOfBirth);

    // Generate payment reference
    const paymentReference = generateReference('REG');

    const registration = new PlayerRegistration({
      firstName,
      lastName,
      dateOfBirth,
      gender,
      phone,
      email,
      club,
      isInternational: isInternational || false,
      nationalityCode: isInternational ? (nationalityCode || undefined) : 'ZMB',
      wtnOptedOut: !!wtnOptedOut,
      parentGuardianName,
      parentGuardianPhone,
      parentGuardianEmail,
      proofOfAgeDocument: age < 18 ? proofOfAgeDocument : undefined,
      status: 'pending_payment',
      paymentReference,
      membershipTypeCode: membershipType.code,
      membershipTypeName: membershipType.name,
      membershipTypeAmount: membershipType.amount,
      paymentAmount: membershipType.amount
    });

    await registration.save();

    res.status(201).json({
      success: true,
      data: {
        referenceNumber: registration.referenceNumber,
        paymentReference,
        amount: membershipType.amount,
        email,
        publicKey: LENCO_PUBLIC_KEY,
        currency: 'ZMW',
        membershipType: membershipType.name
      }
    });
  } catch (error) {
    console.error('Submit and pay error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to submit registration'
    });
  }
};

// @desc    Verify registration payment
// @route   POST /api/player-registration/verify-payment
// @access  Public
export const verifyRegistrationPayment = async (req, res) => {
  try {
    const { paymentReference } = req.body;

    if (!paymentReference) {
      return res.status(400).json({
        success: false,
        message: 'Payment reference is required'
      });
    }

    const registration = await PlayerRegistration.findOne({ paymentReference });

    if (!registration) {
      return res.status(404).json({
        success: false,
        message: 'Registration not found for this payment reference'
      });
    }

    if (registration.status === 'pending_approval' || registration.status === 'approved') {
      return res.status(200).json({
        success: true,
        message: 'Payment already recorded',
        data: {
          referenceNumber: registration.referenceNumber,
          status: registration.status
        }
      });
    }

    // Update status to pending_approval
    registration.status = 'pending_approval';
    registration.paymentDate = new Date();
    registration.paymentMethod = 'online';
    await registration.save();

    res.status(200).json({
      success: true,
      message: 'Payment verified. Your application is now pending admin approval.',
      data: {
        referenceNumber: registration.referenceNumber,
        status: registration.status
      }
    });
  } catch (error) {
    console.error('Verify registration payment error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to verify payment'
    });
  }
};

// @desc    Lookup registration by reference number
// @route   GET /api/player-registration/lookup/:referenceNumber
// @access  Public
export const getRegistrationByReference = async (req, res) => {
  try {
    const { referenceNumber } = req.params;

    const registration = await PlayerRegistration.findOne({ referenceNumber });

    if (!registration) {
      return res.status(404).json({
        success: false,
        message: 'Registration not found'
      });
    }

    res.status(200).json({
      success: true,
      data: {
        referenceNumber: registration.referenceNumber,
        firstName: registration.firstName,
        lastName: registration.lastName,
        membershipTypeName: registration.membershipTypeName,
        paymentAmount: registration.paymentAmount,
        status: registration.status,
        email: registration.email,
        createdAt: registration.createdAt
      }
    });
  } catch (error) {
    console.error('Lookup registration error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to lookup registration'
    });
  }
};

// @desc    Initialize pay-later payment
// @route   POST /api/player-registration/pay-later
// @access  Public
export const initializePayLaterPayment = async (req, res) => {
  try {
    const { referenceNumber, email } = req.body;

    if (!referenceNumber) {
      return res.status(400).json({
        success: false,
        message: 'Reference number is required'
      });
    }

    const registration = await PlayerRegistration.findOne({ referenceNumber });

    if (!registration) {
      return res.status(404).json({
        success: false,
        message: 'Registration not found'
      });
    }

    if (registration.status !== 'pending_payment') {
      return res.status(400).json({
        success: false,
        message: `Registration is already ${registration.status.replace('_', ' ')}`
      });
    }

    // Generate new payment reference
    const paymentReference = generateReference('REG');
    const paymentEmail = email || registration.email;

    if (!paymentEmail) {
      return res.status(400).json({
        success: false,
        message: 'Email is required for online payment'
      });
    }

    // Update registration with payment reference and email
    registration.paymentReference = paymentReference;
    if (email) registration.email = email;
    await registration.save();

    res.status(200).json({
      success: true,
      data: {
        referenceNumber: registration.referenceNumber,
        paymentReference,
        amount: registration.paymentAmount,
        email: paymentEmail,
        publicKey: LENCO_PUBLIC_KEY,
        currency: 'ZMW',
        membershipType: registration.membershipTypeName
      }
    });
  } catch (error) {
    console.error('Initialize pay-later payment error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to initialize payment'
    });
  }
};

// ==================== ADMIN ENDPOINTS ====================

// @desc    Get all registrations (paginated, with filters)
// @route   GET /api/player-registration
// @access  Private (Admin)
export const getRegistrations = async (req, res) => {
  try {
    const { page = 1, limit = 20, status, search } = req.query;

    const query = {};

    if (status) {
      query.status = status;
    }

    if (search) {
      const tokens = search.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 1) {
        const t = tokens[0];
        query.$or = [
          { firstName: { $regex: t, $options: 'i' } },
          { lastName: { $regex: t, $options: 'i' } },
          { phone: { $regex: t, $options: 'i' } },
          { referenceNumber: { $regex: t, $options: 'i' } },
          { email: { $regex: t, $options: 'i' } },
        ];
      } else {
        query.$and = tokens.map(t => ({
          $or: [
            { firstName: { $regex: t, $options: 'i' } },
            { lastName: { $regex: t, $options: 'i' } },
          ]
        }));
      }
    }

    const total = await PlayerRegistration.countDocuments(query);
    const registrations = await PlayerRegistration.find(query)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(parseInt(limit));

    // Get status counts
    const statusCounts = await PlayerRegistration.aggregate([
      { $group: { _id: '$status', count: { $sum: 1 } } }
    ]);

    const counts = {
      pending_payment: 0,
      pending_approval: 0,
      approved: 0,
      rejected: 0
    };
    statusCounts.forEach(s => { counts[s._id] = s.count; });

    res.status(200).json({
      success: true,
      data: {
        registrations,
        pagination: {
          page: parseInt(page),
          limit: parseInt(limit),
          total,
          pages: Math.ceil(total / limit)
        },
        statusCounts: counts
      }
    });
  } catch (error) {
    console.error('Get registrations error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to get registrations'
    });
  }
};

// @desc    Get single registration
// @route   GET /api/player-registration/:id
// @access  Private (Admin)
export const getRegistration = async (req, res) => {
  try {
    const registration = await PlayerRegistration.findById(req.params.id)
      .populate('reviewedBy', 'firstName lastName')
      .populate('createdUserId', 'firstName lastName zpin')
      .populate('linkedToExistingUserId', 'firstName lastName zpin');

    if (!registration) {
      return res.status(404).json({
        success: false,
        message: 'Registration not found'
      });
    }

    // Find existing User accounts whose first+last name match this
    // registration exactly (case-insensitive). The admin uses these to
    // decide whether this is a duplicate of an existing player.
    const fnRegex = exactNameRegex(registration.firstName);
    const lnRegex = exactNameRegex(registration.lastName);
    const candidates = await User.find({
      firstName: fnRegex,
      lastName: lnRegex,
      role: 'player'
    })
      .select('firstName lastName zpin dateOfBirth gender club isInternational membershipStatus')
      .lean();

    const currentYear = MembershipSubscription.getCurrentYear();
    const nameMatches = await Promise.all(candidates.map(async (u) => {
      const activeSub = await MembershipSubscription.findOne({
        entityId: u._id,
        entityType: 'player',
        year: currentYear,
        status: 'active'
      }).lean();
      const age = u.dateOfBirth
        ? Math.floor((Date.now() - new Date(u.dateOfBirth).getTime()) / (365.25 * 24 * 60 * 60 * 1000))
        : null;
      return {
        _id: u._id,
        firstName: u.firstName,
        lastName: u.lastName,
        fullName: `${u.firstName || ''} ${u.lastName || ''}`.trim(),
        zpin: u.zpin || null,
        dateOfBirth: u.dateOfBirth,
        age,
        gender: u.gender || null,
        club: u.club || null,
        isInternational: !!u.isInternational,
        membershipStatus: u.membershipStatus || null,
        hasActiveSubscription: !!activeSub,
        subscriptionExpiry: activeSub?.endDate || null,
        dobMatches: registration.dateOfBirth ? sameDay(registration.dateOfBirth, u.dateOfBirth) : null,
        clubMatches:
          !!registration.club && !!u.club &&
          registration.club.trim().toLowerCase() === u.club.trim().toLowerCase()
      };
    }));

    const data = registration.toObject();
    data.nameMatches = nameMatches;

    res.status(200).json({
      success: true,
      data
    });
  } catch (error) {
    console.error('Get registration error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to get registration'
    });
  }
};

// @desc    Update registration details (admin fixing typos etc.)
// @route   PUT /api/player-registration/:id
// @access  Private (Admin)
export const updateRegistration = async (req, res) => {
  try {
    const allowedFields = [
      'firstName', 'lastName', 'dateOfBirth', 'gender', 'phone', 'email',
      'club', 'isInternational', 'nationalityCode', 'wtnOptedOut',
      'parentGuardianName', 'parentGuardianPhone', 'parentGuardianEmail', 'adminNotes'
    ];

    const updateData = {};
    allowedFields.forEach(field => {
      if (req.body[field] !== undefined) {
        updateData[field] = req.body[field];
      }
    });

    // If DOB or international status changed, recalculate membership type
    if (updateData.dateOfBirth || updateData.isInternational !== undefined) {
      const registration = await PlayerRegistration.findById(req.params.id);
      if (!registration) {
        return res.status(404).json({ success: false, message: 'Registration not found' });
      }

      const dob = updateData.dateOfBirth || registration.dateOfBirth;
      const isIntl = updateData.isInternational !== undefined ? updateData.isInternational : registration.isInternational;
      const age = calculateAge(dob);
      const membershipType = await determineMembershipType(age, isIntl);

      updateData.membershipTypeCode = membershipType.code;
      updateData.membershipTypeName = membershipType.name;
      updateData.membershipTypeAmount = membershipType.amount;
      updateData.paymentAmount = membershipType.amount;
    }

    const registration = await PlayerRegistration.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: true, runValidators: true }
    );

    if (!registration) {
      return res.status(404).json({
        success: false,
        message: 'Registration not found'
      });
    }

    res.status(200).json({
      success: true,
      data: registration
    });
  } catch (error) {
    console.error('Update registration error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to update registration'
    });
  }
};

// @desc    Approve registration (create User)
// @route   POST /api/player-registration/:id/approve
// @access  Private (Admin)
export const approveRegistration = async (req, res) => {
  try {
    const { adminNotes } = req.body;

    const registration = await PlayerRegistration.findById(req.params.id);

    if (!registration) {
      return res.status(404).json({
        success: false,
        message: 'Registration not found'
      });
    }

    if (registration.status === 'approved') {
      return res.status(400).json({
        success: false,
        message: 'Registration has already been approved'
      });
    }

    if (registration.status !== 'pending_approval' && registration.status !== 'pending_payment') {
      return res.status(400).json({
        success: false,
        message: 'Registration must be in pending_payment or pending_approval status to approve. Current status: ' + registration.status
      });
    }

    // Determine whether payment has been made
    const hasPaid = registration.status === 'pending_approval' || !!registration.paymentDate;

    // Determine the user's membership type for ZPIN generation
    const age = calculateAge(registration.dateOfBirth);
    const membershipType = age < 18 ? 'junior' : 'adult';

    // If paid, resolve the MembershipType up-front so we can fail fast
    // (before creating User/registration state) if it's missing. A missing
    // MembershipType was previously swallowed, leaving approved players with
    // no subscription and making them invisible on Membership Management.
    let paidMembershipType = null;
    if (hasPaid) {
      paidMembershipType =
        (registration.membershipTypeCode &&
          (await MembershipType.findOne({ code: registration.membershipTypeCode }))) ||
        (await MembershipType.findOne({ code: membershipType === 'junior' ? 'zpin_junior' : 'zpin_senior' }));
      if (!paidMembershipType) {
        return res.status(500).json({
          success: false,
          message: `Cannot approve: MembershipType "${registration.membershipTypeCode || (membershipType === 'junior' ? 'zpin_junior' : 'zpin_senior')}" is not seeded. Run the membershipTypes seed and retry.`
        });
      }
    }

    // Generate ZPIN
    const zpin = await generateNextZPIN(membershipType);

    // Create User record — if unpaid, membership is expired so player can pay later
    const userData = {
      firstName: registration.firstName,
      lastName: registration.lastName,
      dateOfBirth: registration.dateOfBirth,
      gender: registration.gender,
      phone: registration.phone,
      email: registration.email || undefined,
      club: registration.club || undefined,
      isInternational: registration.isInternational,
      nationalityCode: registration.nationalityCode || (registration.isInternational ? undefined : 'ZMB'),
      wtnConsent: {
        optedOut: !!registration.wtnOptedOut,
        guardianConsent: calculateAge(registration.dateOfBirth) < 18 ? !registration.wtnOptedOut : undefined,
        recordedAt: registration.createdAt || new Date(),
        recordedBy: 'registration form'
      },
      parentGuardianName: registration.parentGuardianName || undefined,
      parentGuardianPhone: registration.parentGuardianPhone || undefined,
      parentGuardianEmail: registration.parentGuardianEmail || undefined,
      role: 'player',
      zpin,
      membershipType,
      membershipStatus: hasPaid ? 'active' : 'expired',
      ...(hasPaid ? {
        membershipExpiry: new Date(new Date().getFullYear() + 1, 0, 31), // End of next Jan
        lastPaymentDate: registration.paymentDate,
        lastPaymentAmount: registration.paymentAmount
      } : {})
    };

    const user = new User(userData);
    await user.save();
    enqueuePlayer(user);

    // Update registration
    registration.status = 'approved';
    registration.reviewedBy = req.user._id;
    registration.reviewedAt = new Date();
    registration.createdUserId = user._id;
    if (adminNotes) registration.adminNotes = adminNotes;
    await registration.save();

    // If the player paid as part of registration, create a MembershipSubscription
    // for the current year so the player listing (which derives status from
    // subscriptions) shows them as active. Without this row, the registration
    // payment lives only as a Transaction and the player surfaces as expired.
    if (hasPaid) {
      const currentYear = MembershipSubscription.getCurrentYear();
      const existingSub = await MembershipSubscription.findOne({
        entityId: user._id,
        entityType: 'player',
        year: currentYear,
      });
      if (!existingSub) {
        // Find the registration's Transaction so we can carry forward the receipt
        const regTxn = await Transaction.findOne({
          $or: [
            { reference: registration.paymentReference },
            { relatedId: registration._id, relatedModel: 'PlayerRegistration' },
          ],
          status: 'completed',
        }).sort({ createdAt: -1 });

        const sub = new MembershipSubscription({
          entityType: 'player',
          entityId: user._id,
          entityModel: 'User',
          entityName: `${user.firstName} ${user.lastName}`,
          membershipType: paidMembershipType._id,
          membershipTypeName: registration.membershipTypeName || paidMembershipType.name,
          membershipTypeCode: registration.membershipTypeCode || paidMembershipType.code,
          year: currentYear,
          startDate: registration.paymentDate || new Date(),
          endDate: MembershipSubscription.getYearEndDate(currentYear),
          amount: registration.paymentAmount || paidMembershipType.amount,
          currency: paidMembershipType.currency || 'ZMW',
          status: 'active',
          paymentMethod: registration.paymentMethod || 'online',
          paymentReference: registration.paymentReference || `REG-${registration.referenceNumber}`,
          transactionId: regTxn?.transactionId || null,
          paymentDate: registration.paymentDate || new Date(),
          receiptNumber: regTxn?.receiptNumber || null,
          zpin: user.zpin,
          processedBy: req.user._id,
          notes: `Auto-created from registration ${registration.referenceNumber} on approval`,
        });
        await sub.save();
      }
    }

    // Send confirmation email if email exists
    if (registration.email) {
      try {
        const statusText = hasPaid ? 'Active' : 'Expired (Payment Pending)';
        const nextSteps = hasPaid
          ? '<p>You can now participate in ZTA-sanctioned tournaments and activities.</p>'
          : `<p>Your registration has been approved but your membership is not yet active. To activate your ZPIN, please complete your membership payment of <strong>K${registration.paymentAmount}</strong> on our website.</p>`;

        await sendEmail({
          email: registration.email,
          subject: 'ZPIN Registration Approved - Zambia Tennis Association',
          html: `
            <h2>Registration Approved!</h2>
            <p>Dear ${registration.firstName},</p>
            <p>Your player registration has been approved by the Zambia Tennis Association.</p>
            <p><strong>Your Details:</strong></p>
            <ul>
              <li>ZPIN: <strong>${zpin}</strong></li>
              <li>Name: ${registration.firstName} ${registration.lastName}</li>
              <li>Membership Type: ${registration.membershipTypeName}</li>
              <li>Status: ${statusText}</li>
            </ul>
            ${nextSteps}
            <p>Best regards,<br>Zambia Tennis Association</p>
          `
        });
      } catch (emailError) {
        console.error('Failed to send approval email:', emailError);
      }
    }

    res.status(200).json({
      success: true,
      message: hasPaid
        ? 'Registration approved and player created successfully'
        : 'Registration approved. Player created with expired membership — awaiting ZPIN payment.',
      data: {
        registration,
        user: {
          _id: user._id,
          firstName: user.firstName,
          lastName: user.lastName,
          zpin: user.zpin,
          membershipType: user.membershipType,
          membershipStatus: user.membershipStatus
        }
      }
    });
  } catch (error) {
    console.error('Approve registration error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to approve registration'
    });
  }
};

// @desc    Approve a registration as a renewal for an existing User instead
//          of creating a new one. Used when admin recognises the registrant
//          as an already-registered player to avoid duplicate accounts.
// @route   POST /api/player-registration/:id/approve-as-existing
// @access  Private (Admin)
export const approveRegistrationAsExisting = async (req, res) => {
  try {
    const { existingUserId, adminNotes } = req.body;
    if (!existingUserId) {
      return res.status(400).json({ success: false, message: 'existingUserId is required' });
    }

    const registration = await PlayerRegistration.findById(req.params.id);
    if (!registration) {
      return res.status(404).json({ success: false, message: 'Registration not found' });
    }
    if (registration.status === 'approved') {
      return res.status(400).json({ success: false, message: 'Registration has already been approved' });
    }
    if (registration.status !== 'pending_approval' && registration.status !== 'pending_payment') {
      return res.status(400).json({
        success: false,
        message: `Registration must be in pending_payment or pending_approval status. Current: ${registration.status}`
      });
    }

    const existingUser = await User.findById(existingUserId);
    if (!existingUser || existingUser.role !== 'player') {
      return res.status(404).json({ success: false, message: 'Existing player not found' });
    }

    // Defence-in-depth: name must match the registration. Even though the
    // admin selected this user, we reject if the names don't line up so
    // that a stale UI or copy-paste error can't merge unrelated records.
    const sameName =
      (registration.firstName || '').trim().toLowerCase() === (existingUser.firstName || '').trim().toLowerCase() &&
      (registration.lastName || '').trim().toLowerCase() === (existingUser.lastName || '').trim().toLowerCase();
    if (!sameName) {
      return res.status(400).json({
        success: false,
        message: 'Existing player name does not match the registration. Use the regular approve flow if this is a different person.'
      });
    }

    const hasPaid = registration.status === 'pending_approval' || !!registration.paymentDate;
    if (!hasPaid) {
      return res.status(400).json({
        success: false,
        message: 'Registration payment is not yet recorded. Record the payment before merging into an existing player.'
      });
    }

    const currentYear = MembershipSubscription.getCurrentYear();
    const existingActive = await MembershipSubscription.findOne({
      entityId: existingUser._id,
      entityType: 'player',
      year: currentYear,
      status: 'active'
    });
    if (existingActive) {
      return res.status(400).json({
        success: false,
        message: `${existingUser.firstName} ${existingUser.lastName} already has an active ${currentYear} subscription. Refund the registration payment instead of merging.`
      });
    }

    // Resolve the membership type for the existing user (recompute from
    // their age/nationality — the registration's stored type might reflect
    // the registrant's claimed details, not the existing user's).
    const age = calculateAge(existingUser.dateOfBirth);
    const membershipType = await determineMembershipType(age, existingUser.isInternational);
    const paidMembershipType = membershipType?._id
      ? membershipType
      : await MembershipType.findOne({ code: registration.membershipTypeCode });
    if (!paidMembershipType?._id) {
      return res.status(500).json({
        success: false,
        message: 'Cannot resolve a seeded MembershipType for this player. Run the membershipTypes seed and retry.'
      });
    }

    // Carry the registration's transaction over so the receipt and audit
    // trail stay linked.
    const regTxn = await Transaction.findOne({
      $or: [
        { reference: registration.paymentReference },
        { relatedId: registration._id, relatedModel: 'PlayerRegistration' },
      ],
      status: 'completed',
    }).sort({ createdAt: -1 });

    // Reuse any pending sub for this user/year if one exists; otherwise
    // create a fresh active one.
    let sub = await MembershipSubscription.findOne({
      entityId: existingUser._id,
      entityType: 'player',
      year: currentYear,
      status: { $in: ['pending', 'cancelled'] }
    });
    if (sub) {
      sub.membershipType = paidMembershipType._id;
      sub.membershipTypeName = paidMembershipType.name;
      sub.membershipTypeCode = paidMembershipType.code;
      sub.amount = registration.paymentAmount || paidMembershipType.amount;
      sub.currency = paidMembershipType.currency || 'ZMW';
      sub.status = 'active';
      sub.paymentMethod = registration.paymentMethod || 'online';
      sub.paymentReference = registration.paymentReference || `REG-${registration.referenceNumber}`;
      sub.transactionId = regTxn?.transactionId || sub.transactionId || null;
      sub.paymentDate = registration.paymentDate || new Date();
      sub.receiptNumber = regTxn?.receiptNumber || sub.receiptNumber || null;
      sub.zpin = existingUser.zpin;
      sub.processedBy = req.user._id;
      sub.notes = `Reconciled from registration ${registration.referenceNumber}`;
      await sub.save();
    } else {
      sub = new MembershipSubscription({
        entityType: 'player',
        entityId: existingUser._id,
        entityModel: 'User',
        entityName: `${existingUser.firstName} ${existingUser.lastName}`,
        membershipType: paidMembershipType._id,
        membershipTypeName: paidMembershipType.name,
        membershipTypeCode: paidMembershipType.code,
        year: currentYear,
        startDate: registration.paymentDate || new Date(),
        endDate: MembershipSubscription.getYearEndDate(currentYear),
        amount: registration.paymentAmount || paidMembershipType.amount,
        currency: paidMembershipType.currency || 'ZMW',
        status: 'active',
        paymentMethod: registration.paymentMethod || 'online',
        paymentReference: registration.paymentReference || `REG-${registration.referenceNumber}`,
        transactionId: regTxn?.transactionId || null,
        paymentDate: registration.paymentDate || new Date(),
        receiptNumber: regTxn?.receiptNumber || null,
        zpin: existingUser.zpin,
        processedBy: req.user._id,
        notes: `Reconciled from registration ${registration.referenceNumber}`,
      });
      await sub.save();
    }

    // Refresh the existing user's status fields without re-running full
    // schema validation (imported records may be missing optional-but-
    // conditionally-required fields).
    await User.findByIdAndUpdate(
      existingUser._id,
      {
        membershipStatus: 'active',
        membershipExpiry: MembershipSubscription.getYearEndDate(currentYear),
        lastPaymentDate: registration.paymentDate || new Date(),
        lastPaymentAmount: registration.paymentAmount || paidMembershipType.amount,
        // The renewal form carries the latest WTN publication choice
        'wtnConsent.optedOut': !!registration.wtnOptedOut,
        'wtnConsent.recordedAt': registration.createdAt || new Date(),
        'wtnConsent.recordedBy': 'registration form',
        ...(registration.nationalityCode && !existingUser.nationalityCode
          ? { nationalityCode: registration.nationalityCode } : {}),
      },
      { runValidators: false }
    );
    enqueuePlayer(existingUser);

    registration.status = 'approved';
    registration.reviewedBy = req.user._id;
    registration.reviewedAt = new Date();
    registration.linkedToExistingUserId = existingUser._id;
    const mergeNote = `Merged into existing player ${existingUser.firstName} ${existingUser.lastName}` +
      `${existingUser.zpin ? ` (${existingUser.zpin})` : ''} by ${req.user.firstName || ''} ${req.user.lastName || ''}`.trim() +
      ` on ${new Date().toISOString().slice(0, 10)}`;
    registration.adminNotes = adminNotes
      ? `${adminNotes}\n${mergeNote}`
      : mergeNote;
    await registration.save();

    if (registration.email) {
      try {
        await sendEmail({
          email: registration.email,
          subject: 'ZPIN Renewal Confirmed - Zambia Tennis Association',
          html: `
            <h2>ZPIN Renewal Confirmed</h2>
            <p>Dear ${registration.firstName},</p>
            <p>We've reconciled your registration with your existing ZTA player record.
               Your ZPIN <strong>${existingUser.zpin}</strong> is now active for ${currentYear}.</p>
            <p>You don't need to create a new account — keep using your existing ZPIN for tournaments and rankings.</p>
            <p>Best regards,<br>Zambia Tennis Association</p>
          `
        });
      } catch (emailError) {
        console.error('Failed to send merge confirmation email:', emailError);
      }
    }

    res.status(200).json({
      success: true,
      message: 'Registration approved as renewal for existing player',
      data: {
        registration,
        user: {
          _id: existingUser._id,
          firstName: existingUser.firstName,
          lastName: existingUser.lastName,
          zpin: existingUser.zpin,
        },
        subscription: { _id: sub._id, status: sub.status, year: sub.year }
      }
    });
  } catch (error) {
    console.error('Approve as existing error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to approve registration as existing player'
    });
  }
};

// @desc    Reject registration
// @route   POST /api/player-registration/:id/reject
// @access  Private (Admin)
export const rejectRegistration = async (req, res) => {
  try {
    const { rejectionReason } = req.body;

    if (!rejectionReason) {
      return res.status(400).json({
        success: false,
        message: 'Rejection reason is required'
      });
    }

    const registration = await PlayerRegistration.findById(req.params.id);

    if (!registration) {
      return res.status(404).json({
        success: false,
        message: 'Registration not found'
      });
    }

    if (registration.status === 'approved') {
      return res.status(400).json({
        success: false,
        message: 'Cannot reject an already approved registration'
      });
    }

    registration.status = 'rejected';
    registration.rejectionReason = rejectionReason;
    registration.reviewedBy = req.user._id;
    registration.reviewedAt = new Date();
    await registration.save();

    // Send rejection email if email exists
    if (registration.email) {
      try {
        await sendEmail({
          email: registration.email,
          subject: 'ZPIN Registration Update - Zambia Tennis Association',
          html: `
            <h2>Registration Update</h2>
            <p>Dear ${registration.firstName},</p>
            <p>We regret to inform you that your player registration application has not been approved.</p>
            <p><strong>Reason:</strong> ${rejectionReason}</p>
            <p>If you believe this is an error or would like to resubmit, please contact us.</p>
            <p>Best regards,<br>Zambia Tennis Association</p>
          `
        });
      } catch (emailError) {
        console.error('Failed to send rejection email:', emailError);
      }
    }

    res.status(200).json({
      success: true,
      message: 'Registration rejected',
      data: registration
    });
  } catch (error) {
    console.error('Reject registration error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to reject registration'
    });
  }
};

// @desc    Record manual/offline payment for a registration
// @route   POST /api/player-registration/:id/record-payment
// @access  Private (Admin)
export const recordManualPaymentForRegistration = async (req, res) => {
  try {
    const { paymentMethod, paymentReference, adminNotes } = req.body;

    if (!paymentMethod) {
      return res.status(400).json({
        success: false,
        message: 'Payment method is required'
      });
    }

    const registration = await PlayerRegistration.findById(req.params.id);

    if (!registration) {
      return res.status(404).json({
        success: false,
        message: 'Registration not found'
      });
    }

    if (registration.status !== 'pending_payment') {
      return res.status(400).json({
        success: false,
        message: 'Payment can only be recorded for registrations with pending_payment status'
      });
    }

    registration.status = 'pending_approval';
    registration.paymentMethod = paymentMethod;
    registration.paymentDate = new Date();
    if (paymentReference) registration.paymentReference = paymentReference;
    if (adminNotes) registration.adminNotes = adminNotes;
    await registration.save();

    // Create a transaction record for manual payment
    try {
      const transaction = new Transaction({
        reference: paymentReference || `MANUAL-REG-${registration.referenceNumber}`,
        type: 'registration',
        amount: registration.paymentAmount,
        currency: 'ZMW',
        payerName: `${registration.firstName} ${registration.lastName}`,
        payerEmail: registration.email,
        payerPhone: registration.phone,
        status: 'completed',
        paymentGateway: 'manual',
        paymentMethod: paymentMethod === 'mobile_money' ? 'mobile_money' : paymentMethod,
        relatedId: registration._id,
        relatedModel: 'PlayerRegistration',
        description: `Player Registration - ${registration.membershipTypeName} (Manual)`,
        metadata: {
          registrationRef: registration.referenceNumber,
          membershipType: registration.membershipTypeCode
        },
        paymentDate: new Date()
      });
      await transaction.save();
    } catch (txError) {
      console.error('Failed to create transaction for manual registration payment:', txError);
    }

    res.status(200).json({
      success: true,
      message: 'Payment recorded. Registration is now pending approval.',
      data: registration
    });
  } catch (error) {
    console.error('Record manual payment error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to record payment'
    });
  }
};
