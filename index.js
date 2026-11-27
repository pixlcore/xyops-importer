#!/usr/bin/env node

// @pixlcore/xyops-importer
// A simple command-line xyOps importer utility for bootstrapping a new install.
// Copyright (c) 2026 PixlCore LLC.  MIT License.

const fs = require('fs');
const os = require('os');
const { setTimeout: sleep } = require('timers/promises');
const PixlRequest = require('pixl-request');
const cli = require('pixl-cli');
const Tools = cli.Tools;
const pkg = require('./package.json');

const app = {
	
	async run() {
		// Validate local inputs before opening a session.
		const { XYOPS_BASE_URL, XYOPS_CREDENTIALS, XYOPS_ALLOW_UNAUTHORIZED } = process.env;
		if (!XYOPS_BASE_URL) throw new Error("Missing required environment variable: XYOPS_BASE_URL");
		if (!XYOPS_CREDENTIALS) throw new Error("Missing required environment variable: XYOPS_CREDENTIALS");
		
		const base = new URL(XYOPS_BASE_URL);
		if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
			throw new Error("XYOPS_BASE_URL must be an HTTP or HTTPS base URL.");
		}
		this.apiURL = base.origin + base.pathname.replace(/\/+$/, '') + '/api/';
		
		// Split on the first colon so passwords can contain colons.
		const colon = XYOPS_CREDENTIALS.indexOf(':');
		if (colon < 1 || colon === XYOPS_CREDENTIALS.length - 1) {
			throw new Error("XYOPS_CREDENTIALS must be in username:password format.");
		}
		const username = XYOPS_CREDENTIALS.slice(0, colon);
		const password = XYOPS_CREDENTIALS.slice(colon + 1);
		
		if (!cli.args.other || cli.args.other.length !== 1) throw new Error("Usage: xyops-importer <XYBK file> [--danger]");
		const file = cli.args.other[0];
		if (!fs.statSync(file).isFile()) throw new Error("Expected a regular XYBK file: " + file);
		fs.accessSync(file, fs.constants.R_OK);
		
		this.request = new PixlRequest( `xyOps Importer v${pkg.version} (Node.js); ${os.hostname()} (${os.platform()}/${os.arch()}); ${process.argv[1]}` );
		this.request.setRetries( 5 );
		this.request.setRetryDelay( 50 );
		this.request.setRetryDelayMax( 8000 );
		this.request.setKeepAlive( true );
		
		if (['1', 'true'].includes(XYOPS_ALLOW_UNAUTHORIZED)) {
			this.request.setOptions({ rejectUnauthorized: false });
		}
		
		cli.println("\nLogging in to xyOps...");
		const { resp, data } = await this.sendRequest( 'user/login', { username, password } );
		
		// A stock install returns the session ID in a cookie. Cookie-free installs return it in JSON.
		const cookie = (resp.headers['set-cookie'] || []).find( value => value.startsWith('session_id=') );
		const session_id = data.session_id || cookie?.match(/^session_id=([^;]+)/)?.[1];
		if (!session_id) throw new Error("No session ID returned from login.");
		const headers = { 'X-Session-ID': session_id };
		if (data.csrf_token) headers['X-CSRF-Token'] = data.csrf_token;
		
		let import_error;
		try {
			// A lost response can leave an import running. Submit the upload only once.
			cli.println("Uploading XYBK file...");
			const params = cli.args.danger === true ? { danger: 'true' } : {};
			const { data: { id } } = await this.sendRequest( 'app/admin_import_data', params, { headers, files: { file1: file }, retries: 0 } );
			if (!id) throw new Error("No internal job ID returned from import.");
			await this.waitForInternalJob(id, headers);
		}
		catch (err) {
			import_error = err;
			throw err;
		}
		finally {
			// Close the session even if the upload or verification failed.
			cli.println("Logging out of xyOps...");
			try { await this.sendRequest( 'user/logout', {}, { headers } ); }
			catch (err) {
				if (!import_error) throw err;
				console.error("Logout failed: " + err.message);
			}
			cli.print("\n");
		}
	},
	
	async waitForInternalJob(id, headers) {
		cli.println(`Waiting for import job ${id}...`);
		let last_percent;
		
		// Wait for our job to leave the running list. Other internal jobs can keep running.
		while (true) {
			const { data: { rows } } = await this.sendRequest( 'app/get_internal_jobs', null, { headers } );
			if (!Array.isArray(rows)) throw new Error("Invalid internal job list returned by xyOps.");
			const job = rows.find( row => row.id === id );
			if (!job) break;
			
			const percent = Math.floor(job.progress * 100);
			if (Number.isFinite(percent) && (percent !== last_percent)) {
				cli.println(`Import progress: ${percent}%`);
				last_percent = percent;
			}
			await sleep(1000);
		}
		
		// The Activity entry is written asynchronously after the job leaves the running list.
		const query = { query: 'action:internal_job', limit: 25 };
		for (let attempt = 0; attempt < 10; attempt++) {
			const { data: { rows } } = await this.sendRequest( 'app/search_activity', null, { headers, query } );
			if (!Array.isArray(rows)) throw new Error("Invalid activity search response from xyOps.");
			const result = rows.find( row => row.job && row.job.id === id );
			if (result) {
				console.log(result.job.details);
				return;
			}
			await sleep(1000);
		}
		throw new Error(`Could not find the Activity report for import job ${id}. Check xyOps for the outcome.`);
	},
	
	async sendRequest(name, req, { query, ...opts } = {}) {
		const url = this.apiURL + name + '/v1' + (query ? '?' + new URLSearchParams(query) : '');
		const options = { ...opts, headers: { ...opts.headers } };
		let result;
		
		if (req === null) result = await this.request.get(url, options);
		else {
			options.data = req;
			if (!options.files) options.json = true;
			result = await this.request.post(url, options);
		}
		
		// xyOps sends its error descriptions in JSON, including on HTTP errors.
		const { resp } = result;
		let data;
		try { data = Tools.sjson.parse( result.data.toString('utf8') ); }
		catch (err) { /* A proxy may return a non-JSON error page. */ }
		
		if (data?.code && data.description) throw new Error(`${name}: ${data.description}`);
		if ((resp.statusCode < 200) || (resp.statusCode >= 300)) {
			throw new Error(`${name}: HTTP ${resp.statusCode} ${resp.statusMessage}`);
		}
		if (data?.code !== 0) throw new Error(`${name}: Invalid API response.`);
		
		return { resp, data };
	}
	
};

app.run().catch( err => {
	console.error("ERROR: " + err.message);
	process.exitCode = 1;
} );
