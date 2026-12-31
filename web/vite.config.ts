import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue";
import tailwindcss from "@tailwindcss/vite";
import { resolve } from "path";

// 照抄 quant-strategy/web/frontend 的形态：vue + tailwind 插件、@ 别名、/api 代理到后端
export default defineConfig({
	plugins: [vue(), tailwindcss()],
	resolve: {
		alias: {
			"@": resolve(__dirname, "src"),
		},
	},
	server: {
		host: "127.0.0.1",
		port: 5173,
		proxy: {
			"/api": {
				target: process.env.VITE_PROXY_TARGET || "http://127.0.0.1:4173",
				changeOrigin: true,
			},
		},
	},
});
