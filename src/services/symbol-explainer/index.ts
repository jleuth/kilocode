// kilocode_change - new file
import * as vscode from "vscode"
import { SymbolExplainer } from "./SymbolExplainer"
import type { ClineProvider } from "../../core/webview/ClineProvider"

let symbolExplainer: SymbolExplainer | undefined

/**
 * Registers the Symbol Explainer service with VS Code
 *
 * Features:
 * - Hover provider showing "⚡ Explain Symbol" action
 * - Command to explain symbol at current cursor position
 * - Keyboard shortcut: Cmd+Shift+Click (Mac) / Ctrl+Shift+Click (Windows/Linux)
 */
export function registerSymbolExplainer(context: vscode.ExtensionContext, provider: ClineProvider): void {
	symbolExplainer = new SymbolExplainer(context, provider)
	context.subscriptions.push(symbolExplainer)

	// Register the hover provider
	context.subscriptions.push(symbolExplainer.registerHoverProvider())

	// Register the explain symbol command
	context.subscriptions.push(
		vscode.commands.registerCommand(
			"kilo-code.explainSymbol",
			async (args?: { document?: string; line?: number; character?: number }) => {
				if (!symbolExplainer) {
					vscode.window.showErrorMessage("Symbol Explainer is not initialized.")
					return
				}

				let documentUri: vscode.Uri
				let position: vscode.Position

				if (args?.document && args.line !== undefined && args.character !== undefined) {
					// Called from hover with specific position
					documentUri = vscode.Uri.parse(args.document)
					position = new vscode.Position(args.line, args.character)
				} else {
					// Called from command palette or keyboard shortcut - use current cursor
					const editor = vscode.window.activeTextEditor
					if (!editor) {
						vscode.window.showWarningMessage("No active editor. Open a file and place cursor on a symbol.")
						return
					}
					documentUri = editor.document.uri
					position = editor.selection.active
				}

				await symbolExplainer.explainSymbolAtPosition(documentUri, position)
			},
		),
	)

	// Register command to clear the cache
	context.subscriptions.push(
		vscode.commands.registerCommand("kilo-code.clearSymbolExplanationCache", () => {
			if (symbolExplainer) {
				symbolExplainer.clearCache()
				vscode.window.showInformationMessage("Symbol explanation cache cleared.")
			}
		}),
	)
}

/**
 * Gets the current SymbolExplainer instance
 */
export function getSymbolExplainer(): SymbolExplainer | undefined {
	return symbolExplainer
}
