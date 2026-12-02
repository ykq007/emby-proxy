// Worker 入口：仅做装配。HTTP → router.js。
// 版本号唯一真相源见 util/version.js。
import { handleRequest } from './router.js';

export default {
    fetch: (request, env, ctx) => handleRequest(request, env, ctx),
};
