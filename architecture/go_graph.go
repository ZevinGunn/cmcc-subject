// Inspect Go files without compiling or importing any application package.
package main

import (
	"encoding/json"
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path"
	"regexp"
	"strconv"
)

var validKey = regexp.MustCompile("^[A-Za-z_][A-Za-z0-9_]*$")

func environmentKeys(file *ast.File, alias string) []string {
	var keys []string
	ast.Inspect(file, func(n ast.Node) bool {
		call, ok := n.(*ast.CallExpr)
		if !ok || len(call.Args) != 1 {
			return true
		}
		fn, ok := call.Fun.(*ast.SelectorExpr)
		if !ok || (fn.Sel.Name != "Getenv" && fn.Sel.Name != "LookupEnv") {
			return true
		}
		pkg, ok := fn.X.(*ast.Ident)
		if !ok || pkg.Name != alias || pkg.Obj != nil {
			return true
		}
		arg, ok := call.Args[0].(*ast.BasicLit)
		if !ok || arg.Kind != token.STRING {
			return true
		}
		key, err := strconv.Unquote(arg.Value)
		if err == nil && validKey.MatchString(key) {
			keys = append(keys, key)
		}
		return true
	})
	return keys
}

func main() {
	var files []string
	if err := json.NewDecoder(os.Stdin).Decode(&files); err != nil {
		panic(err)
	}
	imports := map[string][]string{}
	env := map[string][]string{}
	for _, file := range files {
		node, err := parser.ParseFile(token.NewFileSet(), file, nil, 0)
		if err != nil {
			fmt.Fprintln(os.Stderr, "Go 语法未解析", file)
			os.Exit(1)
		}
		dir := path.Dir(file)
		for _, spec := range node.Imports {
			name, err := strconv.Unquote(spec.Path.Value)
			if err != nil {
				fmt.Fprintln(os.Stderr, "Go 导入未解析", file)
				os.Exit(1)
			}
			imports[dir] = append(imports[dir], name)
			if name == "os" {
				alias := name
				if spec.Name != nil {
					alias = spec.Name.Name
				}
				if keys := environmentKeys(node, alias); len(keys) > 0 {
					env[file] = keys
				}
			}
		}
	}
	if err := json.NewEncoder(os.Stdout).Encode(map[string]any{"imports": imports, "env": env}); err != nil {
		panic(err)
	}
}
