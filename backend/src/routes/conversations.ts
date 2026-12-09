import { Router, Request, Response } from 'express';
import sql from 'mssql';
import { v4 as uuidv4 } from 'uuid';
import { getPool } from '../config/database';
import { authenticate } from '../middleware/auth';
import { runAgent, runAgentWithDocument, runAgentWithImages } from '../services/agent-service';
import { CONTRACT_REVIEW_PROMPT } from '../prompts/contract-review';
import { DROP_TO_DONE_PROMPT } from '../prompts/drop-to-done';
import {
  searchContacts,
  searchCompanies,
  searchLeads,
  searchAllBoards,
  formatSearchResults,
  createLead,
  createContact,
  createCompany,
  updateItem,
  updateLeadRelations,
  createUpdate,
  createTimelineItem,
  createTimelineNote,
  MondayApiError,
  BOARDS,
} from '../services/monday-bd-service';
import pdfParse from 'pdf-parse';
import mammoth from 'mammoth';
import { fetchOLTData, fetchCEOBoardData, writeOLTReport } from '../services/monday-service';
import { fetchOutlookData } from '../services/outlook-service';
import { fetchClientBidData } from '../services/powerbi-service';
import { generateLinkedInImage } from '../services/canva-service';
const router = Router();

// All routes require authentication
router.use(authenticate);

// GET / — list conversations for current user, optionally filtered by ?agentId=
router.get('/', async (req: Request, res: Response) => {
  try {
    const pool = await getPool();
    const userId = (req as any).user.userId;
    const agentId = req.query.agentId as string | undefined;

    const request = pool.request().input('user_id', sql.UniqueIdentifier, userId);

    let query = `SELECT c.id, c.agent_id, c.user_id, c.title, c.created_at, c.updated_at
                 FROM conversations c
                 WHERE c.user_id = @user_id AND c.deleted_at IS NULL`;

    if (agentId) {
      query += ' AND c.agent_id = @agent_id';
      request.input('agent_id', sql.UniqueIdentifier, agentId);
    }

    query += ' ORDER BY c.updated_at DESC';

    const result = await request.query(query);

    return res.json({ conversations: result.recordset });
  } catch (error: any) {
    console.error('List conversations error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// GET /:id — get conversation with its messages (verify user ownership)
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const pool = await getPool();
    const userId = (req as any).user.userId;

    // Get conversation
    const convResult = await pool
      .request()
      .input('id', sql.UniqueIdentifier, req.params.id)
      .input('user_id', sql.UniqueIdentifier, userId)
      .query(
        `SELECT id, agent_id, user_id, title, created_at, updated_at
         FROM conversations WHERE id = @id AND user_id = @user_id`
      );

    if (convResult.recordset.length === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Get messages
    const msgResult = await pool
      .request()
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .query(
        `SELECT id, conversation_id, role, content, created_at
         FROM messages WHERE conversation_id = @conversation_id
         ORDER BY created_at ASC`
      );

    return res.json({
      conversation: convResult.recordset[0],
      messages: msgResult.recordset,
    });
  } catch (error: any) {
    console.error('Get conversation error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST / — create conversation
router.post('/', async (req: Request, res: Response) => {
  try {
    const { agentId, title } = req.body;

    if (!agentId) {
      return res.status(400).json({ error: 'agentId is required' });
    }

    const pool = await getPool();
    const userId = (req as any).user.userId;

    // Verify agent access
    const agentResult = await pool
      .request()
      .input('id', sql.UniqueIdentifier, agentId)
      .input('user_id', sql.UniqueIdentifier, userId)
      .query(
        `SELECT id FROM agents WHERE id = @id
         AND (owner_id = @user_id
              OR (visibility = 'team'
                  AND team_id IN (SELECT team_id FROM team_members WHERE user_id = @user_id))
              OR (visibility = 'selected'
                  AND id IN (SELECT agent_id FROM agent_access WHERE user_id = @user_id)))`
      );

    if (agentResult.recordset.length === 0) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const conversationId = uuidv4();
    const now = new Date();

    await pool
      .request()
      .input('id', sql.UniqueIdentifier, conversationId)
      .input('agent_id', sql.UniqueIdentifier, agentId)
      .input('user_id', sql.UniqueIdentifier, userId)
      .input('title', sql.NVarChar, title || null)
      .input('created_at', sql.DateTime2, now)
      .input('updated_at', sql.DateTime2, now)
      .query(
        `INSERT INTO conversations (id, agent_id, user_id, title, created_at, updated_at)
         VALUES (@id, @agent_id, @user_id, @title, @created_at, @updated_at)`
      );

    return res.status(201).json({
      conversation: {
        id: conversationId,
        agent_id: agentId,
        user_id: userId,
        title: title || null,
        created_at: now,
        updated_at: now,
      },
    });
  } catch (error: any) {
    console.error('Create conversation error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /:id/contract — attach a contract PDF to the conversation for review
router.post('/:id/contract', async (req: Request, res: Response) => {
  try {
    const { filename, data } = req.body;

    if (!filename || !data) {
      return res.status(400).json({ error: 'filename and data are required' });
    }
    const lower = filename.toLowerCase();
    const isPdf = lower.endsWith('.pdf');
    const isDocx = lower.endsWith('.docx');
    if (!isPdf && !isDocx) {
      if (lower.endsWith('.doc')) {
        return res.status(400).json({ error: 'Old-format .doc files are not supported. Open it in Word and save as .docx or PDF first.' });
      }
      return res.status(400).json({ error: 'Only PDF and Word (.docx) files are supported.' });
    }
    // ~20 MB PDF limit (base64 is ~33% larger than the file)
    if (typeof data !== 'string' || data.length > 28 * 1024 * 1024) {
      return res.status(400).json({ error: 'File too large. Contracts up to ~20 MB are supported.' });
    }

    const pool = await getPool();
    const userId = (req as any).user.userId;

    const convResult = await pool
      .request()
      .input('id', sql.UniqueIdentifier, req.params.id)
      .input('user_id', sql.UniqueIdentifier, userId)
      .query('SELECT id FROM conversations WHERE id = @id AND user_id = @user_id');

    if (convResult.recordset.length === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    // Extract the text so large contracts can be reviewed without PDF page limits
    let extractedText: string | null = null;
    try {
      const buffer = Buffer.from(data, 'base64');
      if (isPdf) {
        const parsed = await pdfParse(buffer);
        if (parsed.text && parsed.text.trim().length > 2000) {
          extractedText = parsed.text;
        }
      } else {
        const parsed = await mammoth.extractRawText({ buffer });
        if (parsed.value && parsed.value.trim().length > 200) {
          extractedText = parsed.value;
        }
      }
    } catch (parseErr: any) {
      console.error('Document text extraction failed:', parseErr.message);
    }

    // Word files have no native-reading fallback — extraction must succeed
    if (isDocx && !extractedText) {
      return res.status(400).json({ error: 'Could not read text from this Word document. Save it as PDF and try again.' });
    }

    // When text extraction succeeds, the review runs from the text — storing the
    // multi-megabyte PDF bytes is unnecessary and slow on the small DB tier.
    // Keep the bytes only for scanned/image PDFs, which need native reading.
    const storeBytes = extractedText ? '' : data;

    const docId = uuidv4();
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, docId)
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .input('filename', sql.NVarChar, filename)
      .input('media_type', sql.NVarChar, isPdf ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document')
      .input('content_base64', sql.NVarChar(sql.MAX), storeBytes)
      .input('extracted_text', sql.NVarChar(sql.MAX), extractedText)
      .input('uploaded_by', sql.UniqueIdentifier, userId)
      .query(
        `INSERT INTO contract_documents (id, conversation_id, filename, media_type, content_base64, extracted_text, uploaded_by)
         VALUES (@id, @conversation_id, @filename, @media_type, @content_base64, @extracted_text, @uploaded_by)`
      );

    // Record the attachment in the conversation history so it persists
    const messageId = uuidv4();
    const now = new Date();
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, messageId)
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .input('role', sql.NVarChar, 'user')
      .input('content', sql.NVarChar(sql.MAX), `📎 Attached contract: ${filename}`)
      .input('created_at', sql.DateTime2, now)
      .query(
        `INSERT INTO messages (id, conversation_id, role, content, created_at)
         VALUES (@id, @conversation_id, @role, @content, @created_at)`
      );

    return res.status(201).json({
      document: { id: docId, filename },
      message: {
        id: messageId,
        conversation_id: req.params.id,
        role: 'user',
        content: `📎 Attached contract: ${filename}`,
        created_at: now,
      },
    });
  } catch (error: any) {
    console.error('Contract upload error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

// POST /:id/image — send image(s) with a message (badge photos, screenshots for BD drops)
router.post('/:id/image', async (req: Request, res: Response) => {
  try {
    const { content, images } = req.body;

    if (!images || !Array.isArray(images) || images.length === 0) {
      return res.status(400).json({ error: 'At least one image is required' });
    }
    if (images.length > 5) {
      return res.status(400).json({ error: 'Maximum 5 images per message' });
    }

    for (const img of images) {
      if (!img.base64 || !img.mediaType) {
        return res.status(400).json({ error: 'Each image needs base64 and mediaType' });
      }
      const validTypes = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
      if (!validTypes.includes(img.mediaType)) {
        return res.status(400).json({ error: `Unsupported image type: ${img.mediaType}. Use JPEG, PNG, GIF or WebP.` });
      }
    }

    const pool = await getPool();
    const userId = (req as any).user.userId;

    const convResult = await pool
      .request()
      .input('id', sql.UniqueIdentifier, req.params.id)
      .input('user_id', sql.UniqueIdentifier, userId)
      .query('SELECT c.id, c.agent_id FROM conversations c WHERE c.id = @id AND c.user_id = @user_id');

    if (convResult.recordset.length === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const conversation = convResult.recordset[0];

    const agentResult = await pool
      .request()
      .input('id', sql.UniqueIdentifier, conversation.agent_id)
      .query('SELECT system_prompt, model, config FROM agents WHERE id = @id');

    if (agentResult.recordset.length === 0) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const agent = agentResult.recordset[0];
    const userContent = content || 'Process this image.';
    const now = new Date();

    const userMessageId = uuidv4();
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, userMessageId)
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .input('role', sql.NVarChar, 'user')
      .input('content', sql.NVarChar(sql.MAX), `[Image${images.length > 1 ? 's' : ''} attached] ${userContent}`)
      .input('created_at', sql.DateTime2, now)
      .query('INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (@id, @conversation_id, @role, @content, @created_at)');

    const historyResult = await pool
      .request()
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .query('SELECT role, content FROM messages WHERE conversation_id = @conversation_id ORDER BY created_at ASC');

    const msgHistory = historyResult.recordset.map((m: { role: string; content: string }) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content as string,
    }));

    let systemPrompt = agent.system_prompt || 'You are a helpful assistant.';
    const agentConfig = JSON.parse(agent.config || '{}');
    if (agentConfig.integrations?.monday_bd) {
      systemPrompt = DROP_TO_DONE_PROMPT;
    }

    const assistantResponse = await runAgentWithImages(
      systemPrompt,
      msgHistory,
      agent.model || 'claude-sonnet-4-20250514',
      images.map((img: any) => ({ base64: img.base64, mediaType: img.mediaType })),
      8192
    );

    const assistantMessageId = uuidv4();
    const assistantCreatedAt = new Date();
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, assistantMessageId)
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .input('role', sql.NVarChar, 'assistant')
      .input('content', sql.NVarChar(sql.MAX), assistantResponse)
      .input('created_at', sql.DateTime2, assistantCreatedAt)
      .query('INSERT INTO messages (id, conversation_id, role, content, created_at) VALUES (@id, @conversation_id, @role, @content, @created_at)');

    await pool
      .request()
      .input('id', sql.UniqueIdentifier, req.params.id)
      .input('updated_at', sql.DateTime2, assistantCreatedAt)
      .query('UPDATE conversations SET updated_at = @updated_at WHERE id = @id');

    return res.json({
      message: { id: userMessageId, conversation_id: req.params.id, role: 'user', content: `[Image${images.length > 1 ? 's' : ''} attached] ${userContent}`, created_at: now },
      reply: { id: assistantMessageId, conversation_id: req.params.id, role: 'assistant', content: assistantResponse, created_at: assistantCreatedAt },
    });
  } catch (error: any) {
    console.error('Image upload error:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// POST /:id/messages — send a message and get Claude response
router.post('/:id/messages', async (req: Request, res: Response) => {
  try {
    const { content } = req.body;

    if (!content) {
      return res.status(400).json({ error: 'Message content is required' });
    }

    const pool = await getPool();
    const userId = (req as any).user.userId;

    // Verify conversation ownership
    const convResult = await pool
      .request()
      .input('id', sql.UniqueIdentifier, req.params.id)
      .input('user_id', sql.UniqueIdentifier, userId)
      .query(
        `SELECT c.id, c.agent_id
         FROM conversations c
         WHERE c.id = @id AND c.user_id = @user_id`
      );

    if (convResult.recordset.length === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    const conversation = convResult.recordset[0];

    // Load agent config
    const agentResult = await pool
      .request()
      .input('id', sql.UniqueIdentifier, conversation.agent_id)
      .query(
        `SELECT system_prompt, model, config FROM agents WHERE id = @id`
      );

    if (agentResult.recordset.length === 0) {
      return res.status(404).json({ error: 'Agent not found' });
    }

    const agent = agentResult.recordset[0];
    const now = new Date();

    // Insert user message
    const userMessageId = uuidv4();
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, userMessageId)
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .input('role', sql.NVarChar, 'user')
      .input('content', sql.NVarChar(sql.MAX), content)
      .input('created_at', sql.DateTime2, now)
      .query(
        `INSERT INTO messages (id, conversation_id, role, content, created_at)
         VALUES (@id, @conversation_id, @role, @content, @created_at)`
      );

    // Load full conversation history
    const historyResult = await pool
      .request()
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .query(
        `SELECT role, content FROM messages
         WHERE conversation_id = @conversation_id
         ORDER BY created_at ASC`
      );

    const messages = historyResult.recordset.map((m: { role: string; content: string }) => ({
      role: m.role as 'user' | 'assistant',
      content: m.content as string,
    }));

    // Fetch integration data if configured
    let systemPrompt = agent.system_prompt || 'You are a helpful assistant.';
    let assistantContent: string = 'No response generated.';

    try {
      const agentConfig = JSON.parse(agent.config || '{}');

      if (agentConfig.integrations?.monday?.write_to_doc) {
        let mondayContext = '';
        const mondayBoards = agentConfig.integrations.monday.boards || [];
        if (mondayBoards.includes('olt_actions')) {
          mondayContext += await fetchOLTData();
        }
        if (mondayBoards.includes('ceo')) {
          mondayContext += await fetchCEOBoardData();
        }
        if (agentConfig.integrations?.outlook) {
          mondayContext += await fetchOutlookData();
        }

        const structuredPrompt = `${systemPrompt}

${mondayContext ? '# LIVE DATA FROM MONDAY.COM AND OUTLOOK\n' + mondayContext : ''}

You help the CEO prepare the CEO section of the weekly OLT meeting doc. You work in two steps: DRAFT, then WRITE.

STRICT ACCURACY RULES:
- Base every item ONLY on the data above (Monday.com boards, Outlook calendar and emails) or on facts the user has stated in this conversation.
- NEVER invent details, blockers, dates, outcomes, or context that are not explicitly present in that data or the user's messages.
- Use item names exactly as they appear in the data. Do not embellish or expand them.
- If the data is stale, thin, or ambiguous, say so honestly and ask the user what they actually worked on — do not fill gaps with plausible-sounding content.

WORKFLOW:
1. When asked to generate the section, respond with a DRAFT for the user to review. Do not write to the doc.
2. Only write to the doc after the user has seen a draft and explicitly approved it (e.g. "yes", "write it", "publish", "go ahead").

You MUST respond with ONLY valid JSON in one of these two formats:

To show a draft, answer a question, or ask for more information (makes NO changes to the doc):
{"action": "chat", "message": "your reply, markdown formatting allowed"}

To write approved items to the doc (ONLY after the user has explicitly approved a draft):
{"action": "write", "delivered": ["item 1", "item 2", "item 3"], "priorities": ["item 1", "item 2", "item 3"]}

Each delivered/priorities item must be a concise sentence with no numbering or bullet markers.
Return ONLY the JSON object, no other text.`;

        const structuredResponse = await runAgent(
          structuredPrompt,
          messages,
          agent.model || 'claude-sonnet-4-20250514'
        );

        let parsed: any = null;
        try {
          const jsonMatch = structuredResponse.match(/\{[\s\S]*\}/);
          parsed = JSON.parse(jsonMatch ? jsonMatch[0] : structuredResponse);
        } catch {
          parsed = null;
        }

        if (
          parsed?.action === 'write' &&
          Array.isArray(parsed.delivered) && parsed.delivered.length > 0 &&
          Array.isArray(parsed.priorities) && parsed.priorities.length > 0
        ) {
          const delivered: string[] = parsed.delivered;
          const priorities: string[] = parsed.priorities;
          const writeResult = await writeOLTReport(delivered, priorities);
          if (writeResult.success) {
            assistantContent = `Done — I've updated the OLT meeting doc on Monday.com.\n\n**Delivered last week:**\n${delivered.map((d) => `- ${d}`).join('\n')}\n\n**Priorities this week:**\n${priorities.map((p) => `- ${p}`).join('\n')}`;
          } else {
            assistantContent = `I couldn't write to the doc: ${writeResult.message}\n\n**Delivered last week:**\n${delivered.map((d) => `- ${d}`).join('\n')}\n\n**Priorities this week:**\n${priorities.map((p) => `- ${p}`).join('\n')}`;
          }
        } else if (parsed?.action === 'chat' && typeof parsed.message === 'string') {
          assistantContent = parsed.message;
        } else {
          assistantContent = structuredResponse;
        }
        } else if (agentConfig.integrations?.monday_bd) {
        // Drop to Done — BD CRM agent with structured JSON actions
        const bdResponse = await runAgent(
          DROP_TO_DONE_PROMPT,
          messages,
          agent.model || 'claude-sonnet-4-20250514',
          8192
        );

        let bdParsed: any = null;
        try {
          const jsonMatch = bdResponse.match(/\{[\s\S]*\}/);
          bdParsed = JSON.parse(jsonMatch ? jsonMatch[0] : bdResponse);
        } catch {
          bdParsed = null;
        }

        if (!bdParsed?.action) {
          assistantContent = bdResponse;
        } else if (bdParsed.action === 'chat') {
          assistantContent = bdParsed.message || bdResponse;

        } else if (bdParsed.action === 'search') {
          const names: string[] = bdParsed.names || [];
          let crmContext = '';
          const searchErrors: string[] = [];
          for (const name of names) {
            try {
              const results = await searchAllBoards(name);
              crmContext += `\n## Search: "${name}"\n${formatSearchResults(results)}`;
            } catch (searchErr: any) {
              searchErrors.push(searchErr?.message || String(searchErr));
              console.error(`Drop to Done search failed for "${name}":`, searchErr?.message);
              crmContext += `\n## Search: "${name}"\nSEARCH FAILED (${searchErr?.message}). Matches are UNKNOWN — do not create anything for this name; tell the user the search failed.\n`;
            }
          }

          // If every search failed there is nothing safe to act on, so stop before any write.
          if (names.length > 0 && searchErrors.length === names.length) {
            throw new MondayApiError(`I couldn't search the Monday CRM, so nothing was written. ${searchErrors[0]}`);
          }

          const followUp = await runAgent(
            `${DROP_TO_DONE_PROMPT}\n\n# CRM SEARCH RESULTS\n${crmContext}`,
            messages,
            agent.model || 'claude-sonnet-4-20250514',
            8192
          );

          let followParsed: any = null;
          try {
            const m2 = followUp.match(/\{[\s\S]*\}/);
            followParsed = JSON.parse(m2 ? m2[0] : followUp);
          } catch { followParsed = null; }

          if (followParsed?.action === 'create_lead' && followParsed.lead) {
            const created = await createLead(followParsed.lead);
            assistantContent = followParsed.message
              ? `${followParsed.message}\n\nLead created: **${created?.name}** (ID: ${created?.id})`
              : `Lead created: **${created?.name}** (ID: ${created?.id})`;
          } else if (followParsed?.action === 'chat') {
            assistantContent = followParsed.message || followUp;
          } else {
            assistantContent = followParsed?.message || followUp;
          }

        } else if (bdParsed.action === 'create_lead' && bdParsed.lead) {
          const created = await createLead(bdParsed.lead);
          assistantContent = bdParsed.message
            ? `${bdParsed.message}\n\nLead created: **${created?.name}** (ID: ${created?.id})`
            : `Lead created: **${created?.name}** (ID: ${created?.id})`;

        } else if (bdParsed.action === 'propose') {
          assistantContent = bdParsed.message || 'Proposal ready — reply "proceed" to create these items.';

        } else if (bdParsed.action === 'create_approved' && Array.isArray(bdParsed.items)) {
          const createdItems: string[] = [];
          const failedItems: string[] = [];
          for (const item of bdParsed.items) {
            const label =
              item.type === 'company'
                ? item.fields?.name
                : `${item.fields?.firstName ?? ''} ${item.fields?.lastName ?? ''}`.trim();
            try {
              if (item.type === 'company') {
                const co = await createCompany(item.fields);
                item._createdId = co.id;
                createdItems.push(`Company: ${co.name} (ID: ${co.id})`);
              } else if (item.type === 'contact') {
                const ct = await createContact(item.fields);
                item._createdId = ct.id;
                createdItems.push(`Contact: ${ct.name} (ID: ${ct.id})`);
              }
            } catch (createErr: any) {
              console.error(`Drop to Done create ${item.type} failed:`, createErr?.message);
              failedItems.push(`${item.type === 'company' ? 'Company' : 'Contact'}: ${label || '(unnamed)'} — ${createErr?.message}`);
            }
          }

          let linkNote = '';
          if (bdParsed.leadId) {
            const companyIds = bdParsed.items
              .filter((i: any) => i.type === 'company')
              .map((i: any) => i._createdId)
              .filter(Boolean);
            const contactIds = bdParsed.items
              .filter((i: any) => i.type === 'contact')
              .map((i: any) => i._createdId)
              .filter(Boolean);
            if (companyIds.length > 0 || contactIds.length > 0) {
              try {
                await updateLeadRelations(bdParsed.leadId, companyIds, contactIds);
                linkNote = `\n\nLinked to lead ${bdParsed.leadId}.`;
              } catch (linkErr: any) {
                console.error('Drop to Done lead linking failed:', linkErr?.message);
                linkNote = `\n\n⚠️ Items were created but could not be linked to lead ${bdParsed.leadId}: ${linkErr?.message}`;
              }
            }
          }

          const sections: string[] = [];
          if (createdItems.length > 0) {
            sections.push(`Created:\n${createdItems.map((i) => `- ${i}`).join('\n')}`);
          }
          if (failedItems.length > 0) {
            sections.push(`⚠️ Not created (nothing was written for these):\n${failedItems.map((i) => `- ${i}`).join('\n')}`);
          }
          const summary = (sections.join('\n\n') || 'Nothing was created.') + linkNote;

          // Only lead with the model's success message if everything actually went through.
          assistantContent = bdParsed.message && failedItems.length === 0
            ? `${bdParsed.message}\n\n${summary}`
            : summary;

        } else if (bdParsed.action === 'update' && bdParsed.boardId && bdParsed.itemId) {
          await updateItem(bdParsed.boardId, bdParsed.itemId, bdParsed.columnValues || {});
          assistantContent = bdParsed.message || `Item ${bdParsed.itemId} updated.`;

        } else if (bdParsed.action === 'log_activity' && bdParsed.contactId) {
          if (bdParsed.activityType === 'structured' && bdParsed.customActivityId) {
            await createTimelineItem(
              bdParsed.contactId,
              bdParsed.customActivityId,
              bdParsed.title || 'Activity',
              bdParsed.summary || '',
              bdParsed.timestamp || new Date().toISOString()
            );
          } else {
            await createTimelineNote(bdParsed.contactId, bdParsed.summary || bdParsed.title || '');
          }

          if (bdParsed.contactNotes) {
            await createUpdate(bdParsed.contactId, bdParsed.contactNotes);
          }

          assistantContent = bdParsed.message || `Activity logged for contact ${bdParsed.contactId}.`;

        } else {
          assistantContent = bdParsed.message || bdResponse;
        }

        } else if (agentConfig.integrations?.powerbi_bid) {
        // Step 1: identify which client the user is asking about
        const extractResponse = await runAgent(
          'Identify the client company the user wants a bid/no-bid assessment for, based on the conversation. Respond with ONLY valid JSON: {"client": "company name"} if a client has been named, or {"client": null} if no specific client has been mentioned yet. Return ONLY the JSON object.',
          messages,
          agent.model || 'claude-sonnet-4-20250514'
        );

        let clientName: string | null = null;
        try {
          const m = extractResponse.match(/\{[\s\S]*\}/);
          const extracted = JSON.parse(m ? m[0] : extractResponse);
          if (extracted.client && typeof extracted.client === 'string') {
            clientName = extracted.client;
          }
        } catch { /* no client identified */ }

        // Step 2: pull live client data from Power BI, then answer
        let bidContext = '';
        if (clientName) {
          bidContext = await fetchClientBidData(clientName);
        }

        const finalPrompt = `${systemPrompt}
${bidContext
  ? '\n---\n' + bidContext + '\nSTRICT ACCURACY RULES: score the framework using ONLY the live figures above and facts the user has stated. NEVER invent numbers, history, or client details not present in that data. If a figure needed for scoring is missing, say so and ask the user.'
  : '\n---\nNo client has been identified in the conversation yet, or no data could be fetched. If the user wants a bid/no-bid assessment, ask which client the opportunity is for. Do not invent client data.'}`;

        assistantContent = await runAgent(
          finalPrompt,
          messages,
          agent.model || 'claude-sonnet-4-20250514'
        );
            } else if (agentConfig.integrations?.contract_review) {
        // Load the most recent contract attached to this conversation
        const docResult = await pool
          .request()
          .input('conversation_id', sql.UniqueIdentifier, req.params.id)
          .query(
            `SELECT TOP 1 filename, content_base64, extracted_text FROM contract_documents
             WHERE conversation_id = @conversation_id
             ORDER BY uploaded_at DESC`
          );

        const reviewPrompt = `${systemPrompt}\n\n${CONTRACT_REVIEW_PROMPT}`;

        if (docResult.recordset.length === 0) {
          assistantContent = await runAgent(
            reviewPrompt,
            messages,
            agent.model || 'claude-sonnet-4-20250514',
            24000
          );
        } else if (docResult.recordset[0].extracted_text) {
          // Text extraction succeeded at upload — no page limits, works for any size
          const doc = docResult.recordset[0];
          const promptWithContract = `${reviewPrompt}\n\n---\n\n# ATTACHED CONTRACT: ${doc.filename}\nThe full extracted text of the contract under review follows.\n\n${doc.extracted_text}`;
          assistantContent = await runAgent(
            promptWithContract,
            messages,
            agent.model || 'claude-sonnet-4-20250514',
            24000
          );
        } else {
          // Scanned or image-based PDF — Claude reads the file natively (max ~100 pages)
          const doc = docResult.recordset[0];
          assistantContent = await runAgentWithDocument(
            reviewPrompt,
            messages,
            agent.model || 'claude-sonnet-4-20250514',
            doc.content_base64,
            doc.filename,
            24000
          );
        }
      } else if (agentConfig.integrations?.canva_image) {
        const canvaPrompt = `${systemPrompt}

You also produce an on-brand image (generated via Canva) with every finished LinkedIn post. The image displays a short headline in large text.

You MUST respond with ONLY valid JSON in one of these two formats:

To reply conversationally, ask for missing information, or discuss ideas (no post yet):
{"action": "chat", "message": "your reply, markdown formatting allowed"}

When delivering a finished LinkedIn post:
{"action": "post", "copy": "the complete LinkedIn post text, ready to publish", "headline": "5-10 punchy words to appear IN the image", "subtext": "one short supporting line for the image, or an empty string"}

ACCURACY RULES: base posts ONLY on facts the user has provided. NEVER invent project details, client names, statistics or achievements. If a key fact is missing, use action "chat" to ask for it.
Return ONLY the JSON object, no other text.`;

        const canvaResponse = await runAgent(
          canvaPrompt,
          messages,
          agent.model || 'claude-sonnet-4-20250514'
        );

        let parsedPost: any = null;
        try {
          const m = canvaResponse.match(/\{[\s\S]*\}/);
          parsedPost = JSON.parse(m ? m[0] : canvaResponse);
        } catch {
          parsedPost = null;
        }

        if (parsedPost?.action === 'post' && typeof parsedPost.copy === 'string' && typeof parsedPost.headline === 'string') {
          try {
            const imageUrl = await generateLinkedInImage(parsedPost.headline, parsedPost.subtext || '');
            assistantContent = `${parsedPost.copy}\n\n![LinkedIn graphic](${imageUrl})\n\n_Image headline: "${parsedPost.headline}" — the image link expires within 24 hours, so download it soon._`;
          } catch (imageErr: any) {
            assistantContent = `${parsedPost.copy}\n\n⚠️ I wrote the post but couldn't generate the image: ${imageErr.message}`;
          }
        } else if (parsedPost?.action === 'chat' && typeof parsedPost.message === 'string') {
          assistantContent = parsedPost.message;
        } else {
          assistantContent = canvaResponse;
        }
      } else {
        if (agentConfig.integrations?.monday) {
          const mondayBoards = agentConfig.integrations.monday.boards || [];
          let mondayContext = '';
          if (mondayBoards.includes('olt_actions')) {
            mondayContext += await fetchOLTData();
          }
          if (mondayBoards.includes('ceo')) {
            mondayContext += await fetchCEOBoardData();
          }
          if (agentConfig.integrations?.outlook) {
            mondayContext += await fetchOutlookData();
          }
          if (mondayContext) {
            systemPrompt += '\n\n---\n\n# LIVE DATA FROM MONDAY.COM\n' + mondayContext;
          }
        }

        assistantContent = await runAgent(
          systemPrompt,
          messages,
          agent.model || 'claude-sonnet-4-20250514'
        );
      }
    } catch (integrationErr: any) {
      console.error('Integration/agent error:', integrationErr.message);
      assistantContent =
        integrationErr instanceof MondayApiError
          ? `⚠️ ${integrationErr.message}\n\nPlease check the Monday board before trying again, so nothing is written twice.`
          : `Error: ${integrationErr.message}`;
    }

    // Insert assistant message
    const assistantMessageId = uuidv4();
    const assistantCreatedAt = new Date();
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, assistantMessageId)
      .input('conversation_id', sql.UniqueIdentifier, req.params.id)
      .input('role', sql.NVarChar, 'assistant')
      .input('content', sql.NVarChar(sql.MAX), assistantContent)
      .input('created_at', sql.DateTime2, assistantCreatedAt)
      .query(
        `INSERT INTO messages (id, conversation_id, role, content, created_at)
         VALUES (@id, @conversation_id, @role, @content, @created_at)`
      );

    // Update conversation.updated_at
    await pool
      .request()
      .input('id', sql.UniqueIdentifier, req.params.id)
      .input('updated_at', sql.DateTime2, assistantCreatedAt)
      .query('UPDATE conversations SET updated_at = @updated_at WHERE id = @id');

    return res.json({
      message: {
        id: userMessageId,
        conversation_id: req.params.id,
        role: 'user',
        content,
        created_at: now,
      },
      reply: {
        id: assistantMessageId,
        conversation_id: req.params.id,
        role: 'assistant',
        content: assistantContent,
        created_at: assistantCreatedAt,
      },
    });
  } catch (error: any) {
    console.error('Send message error:', error);
    return res.status(500).json({ error: error.message || 'Internal server error' });
  }
});

// DELETE /:id — move conversation to the recycle bin (restorable for 30 days)
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const pool = await getPool();
    const userId = (req as any).user.userId;

    // Soft delete: messages stay in the database for 30 days so the
    // conversation can be restored on request before being purged
    const result = await pool
      .request()
      .input('id', sql.UniqueIdentifier, req.params.id)
      .input('user_id', sql.UniqueIdentifier, userId)
      .query(
        'UPDATE conversations SET deleted_at = GETUTCDATE() WHERE id = @id AND user_id = @user_id AND deleted_at IS NULL'
      );

    if ((result.rowsAffected?.[0] || 0) === 0) {
      return res.status(404).json({ error: 'Conversation not found' });
    }

    return res.json({ message: 'Conversation moved to the recycle bin (restorable for 30 days)' });
  } catch (error: any) {
    console.error('Delete conversation error:', error);
    return res.status(500).json({ error: 'Internal server error' });
  }
});

export default router;
