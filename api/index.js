'use strict';
// Vercel 서버리스 함수 — /api/* 요청이 vercel.json 의 rewrite 로 모두 여기로 온다
const { handleApi } = require('../lib/app');

module.exports = (req, res) => handleApi(req, res);
