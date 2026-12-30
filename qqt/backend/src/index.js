import express from "express";
import cors from "cors";
import morgan from "morgan";
import cookie from "cookie";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { encryptLoungePhone, encryptPhone, encryptWithAes } from "./crypto.js";
import { proxyRequest } from "./httpClient.js";
import {
  DEFAULT_SSP_ID,
  LOUNGE_AES_KEY,
  LOUNGE_BASE,
  LOUNGE_CHECKCODE,
  LOUNGE_REFERER,
  TARGET_REFERER,
} from "./config.js";
import { logLogin } from "./logger.js";

const app = express();
const STAR_DAY_SSP_ID = "75442";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const distDir = path.resolve(__dirname, "../../frontend/dist");
const hasDist = fs.existsSync(distDir);

app.use(express.json());
app.use(
  cors({
    origin: true,
    credentials: true,
  })
);
app.use(morgan("combined"));
if (hasDist) {
  app.use(express.static(distDir));
}

app.get("/api/health", (req, res) => {
  res.set("Cache-Control", "no-store").json({
    ok: true,
    service: "qqt-backend",
    uptimeSeconds: Math.floor(process.uptime()),
  });
});

function relayCookies(res, cookies = []) {
  cookies.forEach((c) => res.append("Set-Cookie", c));
  return cookies.map((item) => cookie.parse(item));
}

function resolveCookieHeader(req) {
  const tokenHeader = req.headers["x-access-token"];
  const token =
    Array.isArray(tokenHeader) && tokenHeader.length
      ? tokenHeader[0]
      : typeof tokenHeader === "string"
      ? tokenHeader
      : "";
  if (token) {
    // 兼容 access_token 与用户导入的完整 Cookie 字符串。
    return token.includes("=") ? token : `access_token=${token}`;
  }
  return req.headers.cookie || "";
}

function loungeCookieHeaders(req) {
  return {
    Cookie: resolveCookieHeader(req),
    Referer: LOUNGE_REFERER,
    "Content-Type": "application/json;charset=UTF-8",
  };
}

function loungeFormHeaders(req) {
  return {
    Cookie: resolveCookieHeader(req),
    Referer: LOUNGE_REFERER,
    "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
  };
}

async function proxyLoungeJson(req, path, data = {}) {
  return proxyRequest(path, {
    base: LOUNGE_BASE,
    method: "POST",
    body: JSON.stringify({ data }),
    headers: loungeCookieHeaders(req),
  });
}

function sendUpstreamJson(res, result) {
  if (result.cookies?.length) relayCookies(res, result.cookies);
  const payload = result.data && typeof result.data === "object" ? result.data : {};
  // 统一保留上游 HTTP 状态，避免把 HTTP 200 下的业务失败误报成成功。
  res.json({ ...payload, upstreamHttpStatus: result.status });
}

function sendLoungeError(res, error, message) {
  console.error(`[lounge] ${message}`, error);
  res.status(502).json({
    status: -1,
    msg: message,
    errorType: "upstream_request_failed",
  });
}

app.post("/api/sms/send", async (req, res) => {
  try {
    const { phone, sspId = DEFAULT_SSP_ID } = req.body;
    if (!phone) {
      res.status(400).json({ status: -1, msg: "手机号不能为空" });
      return;
    }
    const form = new URLSearchParams();
    form.append("phone", encryptPhone(phone));
    form.append("sspId", sspId);
    console.info("[proxy][sms/send] outgoing body", {
      phone: form.get("phone")?.slice(0, 24) + "...",
      sspId,
    });
    const result = await proxyRequest("/new/cmpSmsSend.action", {
      method: "POST",
      body: form.toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Cookie: resolveCookieHeader(req),
      },
    });
    const parsedCookies =
      result.data.status === 1 ? relayCookies(res, result.cookies) : [];
    res.json({
      ...result.data,
      cookies: parsedCookies,
    });
  } catch (error) {
    console.error("[sms/send]", error);
    res.status(502).json({
      status: -1,
      msg: "验证码发送失败，请稍后重试",
    });
  }
});

app.post("/api/login", async (req, res) => {
  const { phone, smsCode, whiteList = false } = req.body || {};
  const requestMeta = {
    phone,
    smsCode,
    whiteList,
    ip: req.ip,
    userAgent: req.headers["user-agent"] || "",
    referer: req.headers.referer || "",
    forwardedFor: req.headers["x-forwarded-for"] || "",
  };
  try {
    if (!phone || !smsCode) {
      logLogin({
        ...requestMeta,
        response: { status: -1, msg: "手机号或验证码缺失" },
        validationFailed: true,
      });
      res.status(400).json({ status: -1, msg: "手机号或验证码缺失" });
      return;
    }
    const path = whiteList ? "/loginW.action" : "/login.action";
    const form = new URLSearchParams();
    form.append("phone", encryptWithAes(phone));
    form.append("smsCode", encryptWithAes(smsCode));
    console.info("[proxy][login] outgoing body", {
      phone: form.get("phone")?.slice(0, 24) + "...",
    });
    const result = await proxyRequest(path, {
      method: "POST",
      body: form.toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
    });
    const parsedCookies = relayCookies(res, result.cookies);
    logLogin({
      ...requestMeta,
      response: result.data,
      cookies: parsedCookies,
    });
    res.json({
      ...result.data,
      cookies: parsedCookies,
    });
  } catch (error) {
    logLogin({
      ...requestMeta,
      error: error instanceof Error ? error.message : String(error),
    });
    console.error("[login]", error);
    res.status(502).json({
      status: -1,
      msg: "登录失败，请稍后重试",
    });
  }
});

app.post("/api/manual/token", (req, res) => {
  const { accessToken, maxAge = 7200 } = req.body || {};
  const requestMeta = {
    accessToken,
    maxAge,
    ip: req.ip,
    userAgent: req.headers["user-agent"] || "",
    referer: req.headers.referer || "",
    forwardedFor: req.headers["x-forwarded-for"] || "",
  };

  if (!accessToken || typeof accessToken !== "string") {
    const response = { status: -1, msg: "accessToken 缺失" };
    logLogin({
      ...requestMeta,
      response,
      validationFailed: true,
      manual: true,
    });
    res.status(400).json(response);
    return;
  }

  try {
    const numericMaxAge = Number(maxAge) || 7200;
    const serialized = cookie.serialize("access_token", accessToken, {
      path: "/",
      maxAge: numericMaxAge,
    });
    res.append("Set-Cookie", serialized);
    const response = {
      status: 1,
      msg: "登录凭证已设置",
      cookies: [cookie.parse(serialized)],
    };
    logLogin({
      ...requestMeta,
      response,
      manual: true,
    });
    res.json(response);
  } catch (error) {
    logLogin({
      ...requestMeta,
      error: error instanceof Error ? error.message : String(error),
      manual: true,
    });
    console.error("[manual-token]", error);
    res.status(500).json({
      status: -1,
      msg: "凭证设置失败，请稍后再试",
    });
  }
});

app.get("/api/user/profile", async (req, res) => {
  try {
    const result = await proxyRequest("/member/func/queryVipLevel.do", {
      method: "POST",
      headers: {
        Cookie: resolveCookieHeader(req),
      },
    });
    res.json(result.data);
  } catch (error) {
    console.error("[user/profile]", error);
    res.status(502).json({
      status: -1,
      msg: "获取用户信息失败，请稍后重试",
    });
  }
});

app.post("/api/logout", async (req, res) => {
  try {
    await proxyRequest("/logout.action", {
      method: "POST",
      headers: {
        Cookie: resolveCookieHeader(req),
      },
    });
    res.status(204).end();
  } catch (error) {
    console.error("[logout]", error);
    res.status(502).json({
      status: -1,
      msg: "退出失败，请稍后再试",
    });
  }
});

app.get("/api/products", async (req, res) => {
  try {
    const phase = req.query.phase || "2";
    const params = new URLSearchParams();
    params.append("phase", String(phase));
    const result = await proxyRequest(
      `/normal/normalNewProdList?${params.toString()}`,
      {
        method: "GET",
        headers: {
          Cookie: resolveCookieHeader(req),
        },
      }
    );
    res.json(result.data);
  } catch (error) {
    console.error("[products:list]", error);
    res.status(502).json({
      status: -1,
      msg: "权益列表获取失败",
    });
  }
});

app.post("/api/products/redeem", async (req, res) => {
  try {
    const {
      productId,
      receivePhone,
      isRandom = 0,
      sourece = 1,
    } = req.body;
    if (!productId) {
      res.status(400).json({ status: -1, msg: "缺少领取参数" });
      return;
    }
    const form = new URLSearchParams();
    form.append("productId", String(productId));
    if (receivePhone) {
      form.append("receivePhone", receivePhone);
    }
    form.append("isRandom", String(isRandom));
    form.append("sourece", String(sourece));

    const result = await proxyRequest("/normal/initNormalNewQy", {
      method: "POST",
      body: form.toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Cookie: resolveCookieHeader(req),
      },
    });
    res.json(result.data);
  } catch (error) {
    console.error("[products:redeem]", error);
    res.status(502).json({
      status: -1,
      msg: "权益领取失败",
    });
  }
});

app.post("/api/star-day/redeem", async (req, res) => {
  try {
    const { productId } = req.body || {};
    const numericProductId = Number(productId);
    if (!Number.isInteger(numericProductId) || numericProductId <= 0) {
      res.status(400).json({ status: -1, msg: "缺少星动日权益ID" });
      return;
    }

    const form = new URLSearchParams();
    form.append("productId", String(numericProductId));
    form.append("receivePhone", "");
    form.append("channelCode", STAR_DAY_SSP_ID);
    form.append("isRandom", "0");
    form.append("sourece", "1");
    const starDayReferer = `${TARGET_REFERER}?sspId=${STAR_DAY_SSP_ID}`;

    console.info("[proxy][star-day/redeem] outgoing body", {
      productId: numericProductId,
      productIdType: typeof numericProductId,
      receivePhone: form.get("receivePhone"),
      channelCode: form.get("channelCode"),
      isRandom: form.get("isRandom"),
      sourece: form.get("sourece"),
      upstreamPath: "/normal/initNormalNewQy",
    });

    const result = await proxyRequest("/normal/initNormalNewQy", {
      method: "POST",
      body: form.toString(),
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Cookie: resolveCookieHeader(req),
        Referer: starDayReferer,
      },
    });
    res.json(result.data);
  } catch (error) {
    console.error("[star-day:redeem]", error);
    res.status(502).json({
      status: -1,
      msg: "星动日权益领取失败",
    });
  }
});

// 全球通机场/高铁休息室接口。请求体与官方页面一致，均为 { data: {...} } JSON。
app.post("/api/lounge/rights", async (req, res) => {
  try {
    const result = await proxyLoungeJson(req, "/paidpurchase/rightsQuery.action", {
      productCode: "GSM",
      channelCode: String(req.body?.channelCode || "74187"),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室权益查询失败");
  }
});

// 休息室独立登录。全球通主页面的会话与 qqtxly 休息室会话分开保存。
app.post("/api/lounge/login/sms", async (req, res) => {
  try {
    const phone = String(req.body?.phone || "").trim();
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      res.status(400).json({ status: -1, msg: "请输入有效的中国移动手机号" });
      return;
    }
    const form = new URLSearchParams();
    form.append("phone", encryptLoungePhone(phone));
    const result = await proxyRequest("/new/cmpSmsSend.action", {
      base: LOUNGE_BASE,
      method: "POST",
      body: form.toString(),
      headers: loungeFormHeaders(req),
    });
    // 不把休息室临时会话写入浏览器 Cookie，避免覆盖移动版主页面会话；由前端随登录请求携带。
    const cookies = (result.cookies || []).map((item) => cookie.parse(item));
    res.json({ ...(result.data || {}), cookies, upstreamHttpStatus: result.status });
  } catch (error) {
    sendLoungeError(res, error, "休息室登录验证码发送失败");
  }
});

app.post("/api/lounge/login", async (req, res) => {
  try {
    const phone = String(req.body?.phone || "").trim();
    const smsCode = String(req.body?.smsCode || "").trim();
    if (!/^1[3-9]\d{9}$/.test(phone) || !/^\d{6}$/.test(smsCode)) {
      res.status(400).json({ status: -1, msg: "手机号或验证码格式不正确" });
      return;
    }
    const form = new URLSearchParams();
    form.append("phone", encryptWithAes(phone, LOUNGE_AES_KEY));
    form.append("smsCode", encryptWithAes(smsCode, LOUNGE_AES_KEY));
    const result = await proxyRequest("/login.action", {
      base: LOUNGE_BASE,
      method: "POST",
      body: form.toString(),
      headers: loungeFormHeaders(req),
    });
    const cookies = (result.cookies || []).map((item) => cookie.parse(item));
    res.json({ ...(result.data || {}), cookies, upstreamHttpStatus: result.status });
  } catch (error) {
    sendLoungeError(res, error, "休息室登录失败");
  }
});

app.post("/api/lounge/session", async (req, res) => {
  try {
    const result = await proxyRequest("/checkLoginStatus.action", {
      base: LOUNGE_BASE,
      method: "POST",
      body: "",
      headers: loungeCookieHeaders(req),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室登录状态查询失败");
  }
});

app.post("/api/lounge/goods", async (req, res) => {
  try {
    const actId = String(req.body?.actId || "").trim();
    if (!actId) {
      res.status(400).json({ status: -1, msg: "缺少休息室活动编号" });
      return;
    }
    const result = await proxyLoungeJson(req, "/paidpurchase/getTravelRightsGoods.action", {
      actId,
      channelCode: String(req.body?.channelCode || "74187"),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室商品查询失败");
  }
});

app.post("/api/lounge/used", async (req, res) => {
  try {
    const result = await proxyLoungeJson(req, "/paidpurchase/getUsedFreeRights.action", {
      productCode: "GSM",
      channelCode: String(req.body?.channelCode || "74187"),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室使用次数查询失败");
  }
});

app.post("/api/lounge/sites", async (req, res) => {
  try {
    const body = req.body || {};
    const result = await proxyLoungeJson(req, "/followcourtesy/getsitelist.action", {
      siteType: String(body.siteType || "1001"),
      siteCode: String(body.siteCode || "").trim(),
      checkcode: encryptWithAes(LOUNGE_CHECKCODE, LOUNGE_AES_KEY),
      tallyNameLabel: String(body.tallyNameLabel || ""),
      outletAttribute: String(body.outletAttribute || ""),
      supplierName: String(body.supplierName || ""),
      networkName: String(body.networkName || ""),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室网点查询失败");
  }
});

app.post("/api/lounge/recommended", async (req, res) => {
  try {
    const body = req.body || {};
    const result = await proxyLoungeJson(req, "/travelstation/getrecommendedsiteinfo.action", {
      ...body,
      siteType: String(body.siteType || "1001"),
      checkcode: encryptWithAes(LOUNGE_CHECKCODE, LOUNGE_AES_KEY),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室推荐网点查询失败");
  }
});

app.post("/api/lounge/regions", async (req, res) => {
  try {
    const body = req.body || {};
    const result = await proxyLoungeJson(req, "/travelstation/listnewsiteinfo.action", {
      ...body,
      siteType: String(body.siteType || "1001"),
      checkcode: encryptWithAes(LOUNGE_CHECKCODE, LOUNGE_AES_KEY),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室地区查询失败");
  }
});

app.post("/api/lounge/outlets", async (req, res) => {
  try {
    const body = req.body || {};
    const result = await proxyLoungeJson(req, "/followcourtesy/getListOutlets.action", {
      ...body,
      siteType: String(body.siteType || "1001"),
      checkcode: encryptWithAes(LOUNGE_CHECKCODE, LOUNGE_AES_KEY),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室网点列表查询失败");
  }
});

app.post("/api/lounge/site-detail", async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.siteCode && !body.id && !body.networkId) {
      res.status(400).json({ status: -1, msg: "缺少网点信息" });
      return;
    }
    const result = await proxyLoungeJson(req, "/followcourtesy/getsitedetail.action", {
      ...body,
      siteCode: String(body.siteCode || body.id || body.networkId),
      checkcode: encryptWithAes(LOUNGE_CHECKCODE, LOUNGE_AES_KEY),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室网点详情查询失败");
  }
});

app.post("/api/lounge/position", async (req, res) => {
  try {
    const { siteCode, longitude, latitude } = req.body || {};
    if (!siteCode || !Number.isFinite(Number(longitude)) || !Number.isFinite(Number(latitude))) {
      res.status(400).json({ status: -1, msg: "请填写网点编号和有效的经纬度" });
      return;
    }
    const result = await proxyLoungeJson(req, "/paidpurchase/userPositionCheck.action", {
      siteCode: String(siteCode),
      longitude: Number(longitude),
      latitude: Number(latitude),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室位置校验失败");
  }
});

app.post("/api/lounge/secondary", async (req, res) => {
  try {
    const result = await proxyLoungeJson(req, "/getSecondaryConfirmation.action", {});
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室安全校验状态查询失败");
  }
});

app.post("/api/lounge/captcha", async (req, res) => {
  try {
    const { ticket, randstr } = req.body || {};
    if (!ticket || !randstr) {
      res.status(400).json({ status: -1, msg: "请填写图形验证码票据和随机串" });
      return;
    }
    const result = await proxyLoungeJson(req, "/paidpurchase/checkCaptcha.action", {
      ticket: String(ticket),
      randstr: String(randstr),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "图形验证码校验失败");
  }
});

app.post("/api/lounge/sms/send", async (req, res) => {
  try {
    const result = await proxyLoungeJson(req, "/provincialverify/sendsmscode.action", {});
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室短信验证码发送失败");
  }
});

app.post("/api/lounge/sms/verify", async (req, res) => {
  try {
    const smsCode = String(req.body?.smsCode || "").trim();
    if (!/^\d{4,8}$/.test(smsCode)) {
      res.status(400).json({ status: -1, msg: "请输入有效的短信验证码" });
      return;
    }
    const result = await proxyLoungeJson(req, "/provincialverify/verifysmscode.action", {
      smsCode,
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室短信验证码校验失败");
  }
});

app.post("/api/lounge/use", async (req, res) => {
  try {
    const body = req.body || {};
    const required = ["actId", "supplierId", "networkId", "skuId"];
    if (required.some((key) => body[key] === undefined || body[key] === null || body[key] === "")) {
      res.status(400).json({ status: -1, msg: "缺少休息室使用参数" });
      return;
    }
    const usageNums = Number(body.usageNums || 1);
    if (!Number.isFinite(usageNums) || usageNums <= 0) {
      res.status(400).json({ status: -1, msg: "使用次数必须为正数" });
      return;
    }
    const result = await proxyLoungeJson(req, "/paidpurchase/useRights.action", {
      productCode: "GSM",
      actId: String(body.actId),
      channelCode: String(body.channelCode || "74187"),
      supplierId: Number(body.supplierId),
      usageNums,
      from: String(body.from || "P00000014059"),
      airportLounge: String(body.airportLounge || "1"),
      networkId: String(body.networkId),
      skuId: String(body.skuId),
      purchaseFlag: Number(body.purchaseFlag || 0),
    });
    sendUpstreamJson(res, result);
  } catch (error) {
    sendLoungeError(res, error, "休息室权益使用失败");
  }
});

app.get("/api/family", async (req, res) => {
  try {
    const result = await proxyRequest("/paidpurchase/familyCircle.action", {
      method: "POST",
      headers: {
        Cookie: resolveCookieHeader(req),
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      },
      body: "",
    });
    res.json(result.data);
  } catch (error) {
    console.error("[family:list]", error);
    res.status(502).json({
      status: -1,
      msg: "家庭圈成员获取失败",
    });
  }
});

if (hasDist) {
  app.get("*", (req, res, next) => {
    if (req.path.startsWith("/api")) {
      return next();
    }
    res.sendFile(path.join(distDir, "index.html"), (err) => {
      if (err) next(err);
    });
  });
}

const PORT = process.env.PORT || 7607;

app.listen(PORT, () => {
  console.log(`Proxy service listening on http://localhost:${PORT}`);
});
