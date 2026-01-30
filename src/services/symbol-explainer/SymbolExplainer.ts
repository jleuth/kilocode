// kilocode_change - new file
import * as vscode from "vscode"
import type { Anthropic } from "@anthropic-ai/sdk"
import type { ClineProvider } from "../../core/webview/ClineProvider"
import { buildApiHandler, type ApiHandler } from "../../api"
import type { ApiStreamTextChunk, ApiStreamUsageChunk } from "../../api/transform/stream"

interface SymbolInfo {
	name: string
	kind: string
	definition?: string
	filePath: string
	lineNumber: number
	references?: number
}

interface CachedExplanation {
	explanation: string
	timestamp: number
	symbolInfo: SymbolInfo
}

// Cache TTL: 30 minutes (for MVP, in-memory only)
const CACHE_TTL_MS = 30 * 60 * 1000

export class SymbolExplainer implements vscode.Disposable {
	private cache: Map<string, CachedExplanation> = new Map()
	private disposables: vscode.Disposable[] = []
	private outputChannel: vscode.OutputChannel
	private isExplaining = false

	constructor(
		private context: vscode.ExtensionContext,
		private provider: ClineProvider,
	) {
		this.outputChannel = vscode.window.createOutputChannel("Kilo Symbol Explainer")
		this.disposables.push(this.outputChannel)
	}

	/**
	 * Registers the hover provider for all languages
	 */
	public registerHoverProvider(): vscode.Disposable {
		const hoverProvider = vscode.languages.registerHoverProvider(
			{ scheme: "file", pattern: "**/*" },
			{
				provideHover: async (document, position, token) => {
					return this.provideHover(document, position, token)
				},
			},
		)
		this.disposables.push(hoverProvider)
		return hoverProvider
	}

	/**
	 * Provides hover content with "Explain Symbol" action
	 */
	private async provideHover(
		document: vscode.TextDocument,
		position: vscode.Position,
		token: vscode.CancellationToken,
	): Promise<vscode.Hover | null> {
		// Get the word at the current position
		const wordRange = document.getWordRangeAtPosition(position)
		if (!wordRange) {
			return null
		}

		const word = document.getText(wordRange)
		if (!word || word.length < 2) {
			return null
		}

		// Check if we have symbol information at this position
		const symbolInfo = await this.getSymbolInfo(document, position)
		if (!symbolInfo) {
			return null
		}

		// Create hover content with "Explain Symbol" command link
		const commandUri = vscode.Uri.parse(
			`command:kilo-code.explainSymbol?${encodeURIComponent(JSON.stringify({ document: document.uri.toString(), line: position.line, character: position.character }))}`,
		)

		const markdown = new vscode.MarkdownString()
		markdown.isTrusted = true
		markdown.supportHtml = true

		// Add symbol type info
		markdown.appendMarkdown(`**${symbolInfo.kind}**: \`${symbolInfo.name}\`\n\n`)

		// Add the explain action
		markdown.appendMarkdown(`[⚡ Explain Symbol](${commandUri})`)

		// Check if we have a cached explanation
		const cacheKey = this.getCacheKey(document.uri, position)
		const cached = this.cache.get(cacheKey)
		if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
			markdown.appendMarkdown(`\n\n---\n\n`)
			markdown.appendMarkdown(`**Explanation:**\n\n${cached.explanation}`)
		}

		return new vscode.Hover(markdown, wordRange)
	}

	/**
	 * Gets symbol information using VS Code's LSP
	 */
	private async getSymbolInfo(document: vscode.TextDocument, position: vscode.Position): Promise<SymbolInfo | null> {
		const wordRange = document.getWordRangeAtPosition(position)
		if (!wordRange) {
			return null
		}

		const word = document.getText(wordRange)

		// Try to get definition information
		let definitions: vscode.Location[] | vscode.LocationLink[] = []
		try {
			definitions =
				(await vscode.commands.executeCommand<vscode.Location[] | vscode.LocationLink[]>(
					"vscode.executeDefinitionProvider",
					document.uri,
					position,
				)) || []
		} catch {
			// Definition provider might not be available for all languages
		}

		// Try to get symbol kind from document symbols
		let symbolKind = "symbol"
		try {
			const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
				"vscode.executeDocumentSymbolProvider",
				document.uri,
			)
			if (symbols) {
				const symbol = this.findSymbolAtPosition(symbols, position)
				if (symbol) {
					symbolKind = vscode.SymbolKind[symbol.kind].toLowerCase()
				}
			}
		} catch {
			// Symbol provider might not be available
		}

		// Get reference count
		let referenceCount = 0
		try {
			const references = await vscode.commands.executeCommand<vscode.Location[]>(
				"vscode.executeReferenceProvider",
				document.uri,
				position,
			)
			referenceCount = references?.length || 0
		} catch {
			// Reference provider might not be available
		}

		// Get definition content if available
		let definitionContent: string | undefined
		if (definitions.length > 0) {
			const def = definitions[0]
			const defUri = "targetUri" in def ? def.targetUri : def.uri
			const defRange = "targetRange" in def ? def.targetRange : def.range

			try {
				const defDoc = await vscode.workspace.openTextDocument(defUri)
				// Get a few lines of context around the definition
				const startLine = Math.max(0, defRange.start.line - 2)
				const endLine = Math.min(defDoc.lineCount - 1, defRange.end.line + 10)
				const defText = defDoc.getText(new vscode.Range(startLine, 0, endLine, defDoc.lineAt(endLine).text.length))
				definitionContent = defText.trim()
			} catch {
				// Could not read definition
			}
		}

		return {
			name: word,
			kind: symbolKind,
			definition: definitionContent,
			filePath: document.uri.fsPath,
			lineNumber: position.line + 1,
			references: referenceCount,
		}
	}

	/**
	 * Finds a symbol at a specific position in the symbol tree
	 */
	private findSymbolAtPosition(
		symbols: vscode.DocumentSymbol[],
		position: vscode.Position,
	): vscode.DocumentSymbol | null {
		for (const symbol of symbols) {
			if (symbol.range.contains(position)) {
				// Check children first for more specific match
				if (symbol.children.length > 0) {
					const childMatch = this.findSymbolAtPosition(symbol.children, position)
					if (childMatch) {
						return childMatch
					}
				}
				// Check if position is at the symbol's selection range (name)
				if (symbol.selectionRange.contains(position)) {
					return symbol
				}
			}
		}
		return null
	}

	/**
	 * Main method to explain a symbol at a given position
	 */
	public async explainSymbolAtPosition(
		documentUri: vscode.Uri,
		position: vscode.Position,
	): Promise<string | undefined> {
		if (this.isExplaining) {
			vscode.window.showInformationMessage("Already explaining a symbol. Please wait...")
			return
		}

		this.isExplaining = true

		try {
			const document = await vscode.workspace.openTextDocument(documentUri)
			const symbolInfo = await this.getSymbolInfo(document, position)

			if (!symbolInfo) {
				vscode.window.showWarningMessage("Could not find symbol information at this position.")
				return
			}

			// Check cache first
			const cacheKey = this.getCacheKey(documentUri, position)
			const cached = this.cache.get(cacheKey)
			if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
				this.showExplanation(cached.explanation, symbolInfo)
				return cached.explanation
			}

			// Show progress while generating
			return await vscode.window.withProgress(
				{
					location: vscode.ProgressLocation.Notification,
					title: `Explaining ${symbolInfo.kind} "${symbolInfo.name}"...`,
					cancellable: true,
				},
				async (progress, token) => {
					const explanation = await this.generateExplanation(symbolInfo, document, token)

					if (explanation && !token.isCancellationRequested) {
						// Cache the result
						this.cache.set(cacheKey, {
							explanation,
							timestamp: Date.now(),
							symbolInfo,
						})

						this.showExplanation(explanation, symbolInfo)
						return explanation
					}

					return undefined
				},
			)
		} finally {
			this.isExplaining = false
		}
	}

	/**
	 * Generates an explanation using Kilo's API provider
	 */
	private async generateExplanation(
		symbolInfo: SymbolInfo,
		document: vscode.TextDocument,
		token: vscode.CancellationToken,
	): Promise<string | undefined> {
		try {
			// Get the current API configuration
			const state = await this.provider.getState()
			const { apiConfiguration } = state

			if (!apiConfiguration.apiProvider) {
				vscode.window.showErrorMessage(
					"No API provider configured. Please configure a provider in Kilo Code settings.",
				)
				return
			}

			// Build the API handler
			const apiHandler: ApiHandler = buildApiHandler(apiConfiguration)

			// Build context from the document
			const contextLines = this.getContextAroundSymbol(document, symbolInfo)

			// Build the prompt
			const systemPrompt = `You are a code explanation assistant. Your job is to explain code symbols clearly and concisely.
Provide explanations that help developers understand:
1. What the code does (purpose)
2. How it works (key behavior)
3. Where and how it's commonly used (usage patterns)

Keep explanations concise but thorough. Use simple language and avoid unnecessary jargon.
Format your response in plain text without markdown headers.`

			const userPrompt = this.buildExplanationPrompt(symbolInfo, contextLines)

			const messages: Anthropic.Messages.MessageParam[] = [
				{
					role: "user",
					content: userPrompt,
				},
			]

			// Call the API
			const stream = apiHandler.createMessage(systemPrompt, messages, {
				taskId: `symbol-explain-${Date.now()}`,
			})

			let explanation = ""

			for await (const chunk of stream) {
				if (token.isCancellationRequested) {
					return undefined
				}

				if (chunk.type === "text") {
					explanation += (chunk as ApiStreamTextChunk).text
				}
			}

			return explanation.trim()
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			this.outputChannel.appendLine(`[SymbolExplainer] Error generating explanation: ${message}`)
			vscode.window.showErrorMessage(`Failed to generate explanation: ${message}`)
			return undefined
		}
	}

	/**
	 * Builds the explanation prompt
	 */
	private buildExplanationPrompt(symbolInfo: SymbolInfo, contextLines: string): string {
		let prompt = `Explain what this ${symbolInfo.kind} does in the context of this codebase. Be concise but thorough. Include: purpose, key behavior, and where it's commonly used.

**Symbol:** \`${symbolInfo.name}\`
**Type:** ${symbolInfo.kind}
**File:** ${symbolInfo.filePath}
**Line:** ${symbolInfo.lineNumber}`

		if (symbolInfo.references !== undefined && symbolInfo.references > 0) {
			prompt += `\n**References:** ${symbolInfo.references} usages found`
		}

		if (symbolInfo.definition) {
			prompt += `\n\n**Definition:**\n\`\`\`\n${symbolInfo.definition}\n\`\`\``
		}

		prompt += `\n\n**Context around usage:**\n\`\`\`\n${contextLines}\n\`\`\``

		return prompt
	}

	/**
	 * Gets context lines around the symbol
	 */
	private getContextAroundSymbol(document: vscode.TextDocument, symbolInfo: SymbolInfo): string {
		const lineNumber = symbolInfo.lineNumber - 1 // Convert to 0-indexed
		const startLine = Math.max(0, lineNumber - 10)
		const endLine = Math.min(document.lineCount - 1, lineNumber + 10)

		const lines: string[] = []
		for (let i = startLine; i <= endLine; i++) {
			const lineText = document.lineAt(i).text
			const marker = i === lineNumber ? " -> " : "    "
			lines.push(`${i + 1}${marker}${lineText}`)
		}

		return lines.join("\n")
	}

	/**
	 * Shows the explanation in an information message with actions
	 */
	private showExplanation(explanation: string, symbolInfo: SymbolInfo): void {
		const truncatedExplanation = explanation.length > 500 ? explanation.substring(0, 497) + "..." : explanation

		vscode.window
			.showInformationMessage(
				`${symbolInfo.kind} "${symbolInfo.name}": ${truncatedExplanation}`,
				{ modal: false },
				"Add to Kilo Context",
				"Copy",
			)
			.then(async (selection) => {
				if (selection === "Add to Kilo Context") {
					await this.addToKiloContext(explanation, symbolInfo)
				} else if (selection === "Copy") {
					await vscode.env.clipboard.writeText(explanation)
					vscode.window.showInformationMessage("Explanation copied to clipboard!")
				}
			})
	}

	/**
	 * Adds the explanation to Kilo's current task context
	 */
	private async addToKiloContext(explanation: string, symbolInfo: SymbolInfo): Promise<void> {
		try {
			const contextMessage = `**Symbol Explanation for \`${symbolInfo.name}\` (${symbolInfo.kind}):**
File: ${symbolInfo.filePath}:${symbolInfo.lineNumber}

${explanation}`

			// Post to webview to add to chat context
			await this.provider.postMessageToWebview({
				type: "invoke",
				invoke: "setChatBoxMessage",
				text: `${contextMessage}\n\n`,
			})

			// Focus the chat input
			await this.provider.postMessageToWebview({
				type: "action",
				action: "focusInput",
			})

			// Also focus the Kilo sidebar
			await vscode.commands.executeCommand("kilo-code.SidebarProvider.focus")

			vscode.window.showInformationMessage("Symbol explanation added to Kilo context!")
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error)
			this.outputChannel.appendLine(`[SymbolExplainer] Error adding to context: ${message}`)
			vscode.window.showErrorMessage(`Failed to add to Kilo context: ${message}`)
		}
	}

	/**
	 * Generates a cache key for a symbol at a position
	 */
	private getCacheKey(uri: vscode.Uri, position: vscode.Position): string {
		return `${uri.toString()}:${position.line}:${position.character}`
	}

	/**
	 * Clears the explanation cache
	 */
	public clearCache(): void {
		this.cache.clear()
		this.outputChannel.appendLine("[SymbolExplainer] Cache cleared")
	}

	/**
	 * Disposes of resources
	 */
	public dispose(): void {
		this.disposables.forEach((d) => d.dispose())
		this.cache.clear()
	}
}
