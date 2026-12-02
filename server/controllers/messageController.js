const https = require('https');
const { validationResult } = require('express-validator');
const nodemailer = require('nodemailer');
const mongoose = require('mongoose');
const Message = require('../models/Message');

/**
 * Send email via Resend HTTPS API (Port 443 — works on Render Free Tier).
 */
function sendViaResend({ apiKey, to, replyTo, subject, html }) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      from: 'Portfolio Contact <onboarding@resend.dev>',
      to: [to],
      reply_to: replyTo,
      subject,
      html,
    });

    const req = https.request(
      {
        hostname: 'api.resend.com',
        path: '/emails',
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let body = '';
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(JSON.parse(body || '{}'));
          } else {
            reject(new Error(`Resend API error (${res.statusCode}): ${body}`));
          }
        });
      }
    );

    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// POST /api/contact
exports.createMessage = async (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    const firstError = errors.array()[0]?.msg || 'Please check your input fields.';
    return res.status(400).json({ success: false, message: firstError, errors: errors.array() });
  }

  try {
    const { name, email, subject, message } = req.body;
    const recipient = process.env.EMAIL_TO || process.env.EMAIL_USER;
    const emailSubject = `[Portfolio Inquiry] ${subject || 'New Message'} from ${name}`;
    const emailHtml = `
      <div style="font-family: Arial, sans-serif; max-width: 600px; padding: 20px; border: 1px solid #e2e8f0; border-radius: 8px;">
        <h2 style="color: #2563EB; margin-top: 0;">New Message from Portfolio</h2>
        <p><strong>Name:</strong> ${name}</p>
        <p><strong>Email:</strong> <a href="mailto:${email}">${email}</a></p>
        <p><strong>Subject:</strong> ${subject || 'N/A'}</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 16px 0;" />
        <p style="white-space: pre-wrap; line-height: 1.6; color: #1e293b;">${message}</p>
      </div>
    `;

    // Optionally save to MongoDB if connected
    let savedMessage = null;
    try {
      if (mongoose.connection.readyState === 1) {
        savedMessage = await Message.create({ name, email, subject, message });
      }
    } catch (dbErr) {
      console.warn('MongoDB save skipped:', dbErr.message);
    }

    // Prefer Resend HTTPS API (works on Render Free Tier where SMTP ports are blocked)
    let emailSent = false;
    let emailError = null;

    if (process.env.RESEND_API_KEY && recipient) {
      try {
        await sendViaResend({
          apiKey: process.env.RESEND_API_KEY,
          to: recipient,
          replyTo: email,
          subject: emailSubject,
          html: emailHtml,
        });
        emailSent = true;
        console.log(`📧 Email sent via Resend to ${recipient}`);
      } catch (err) {
        emailError = err.message;
        console.error('Resend send failed:', err.message);
      }
    } else if (process.env.EMAIL_USER && process.env.EMAIL_PASS) {
      // Fallback to Nodemailer SMTP (works locally; Render Free Tier blocks SMTP ports 465/587)
      try {
        const transporter = nodemailer.createTransport({
          service: 'gmail',
          auth: {
            user: process.env.EMAIL_USER,
            pass: process.env.EMAIL_PASS,
          },
        });

        await transporter.sendMail({
          from: `"Portfolio Contact" <${process.env.EMAIL_USER}>`,
          to: recipient,
          replyTo: email,
          subject: emailSubject,
          html: emailHtml,
        });
        emailSent = true;
        console.log(`📧 Email sent via SMTP to ${recipient}`);
      } catch (err) {
        emailError = err.message;
        console.error('SMTP email send failed:', err.message);
      }
    } else {
      emailError = 'Email service is not configured on the server.';
      console.warn('⚠️ Neither RESEND_API_KEY nor EMAIL_USER/EMAIL_PASS is configured.');
    }

    if (!emailSent && !savedMessage) {
      return res.status(500).json({
        success: false,
        message: 'Could not deliver message right now. Please check server email settings.',
        error: emailError,
      });
    }

    res.status(201).json({
      success: true,
      emailSent,
      message: 'Thank you! Your message has been sent successfully.',
      data: savedMessage,
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/contact  (protected)
exports.getMessages = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(200).json({ success: true, count: 0, data: [] });
    }
    const page  = parseInt(req.query.page  || '1');
    const limit = parseInt(req.query.limit || '20');
    const skip  = (page - 1) * limit;

    const [messages, total] = await Promise.all([
      Message.find().sort({ createdAt: -1 }).skip(skip).limit(limit),
      Message.countDocuments(),
    ]);

    res.status(200).json({
      success: true,
      count: messages.length,
      total,
      data: messages,
    });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/contact/:id/read  (protected)
exports.markAsRead = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(200).json({ success: true });
    }
    const message = await Message.findByIdAndUpdate(
      req.params.id,
      { read: true },
      { new: true }
    );
    if (!message) {
      return res.status(404).json({ success: false, message: 'Message not found' });
    }
    res.status(200).json({ success: true, data: message });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/contact/:id  (protected)
exports.deleteMessage = async (req, res, next) => {
  try {
    if (mongoose.connection.readyState !== 1) {
      return res.status(200).json({ success: true });
    }
    const message = await Message.findByIdAndDelete(req.params.id);
    if (!message) {
      return res.status(404).json({ success: false, message: 'Message not found' });
    }
    res.status(200).json({ success: true, message: 'Message deleted' });
  } catch (err) {
    next(err);
  }
};
