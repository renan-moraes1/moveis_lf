const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const PDFDocument = require('pdfkit');
const session = require('express-session');
// Trocado para bcryptjs para total estabilidade em servidores Linux/VPS
const bcrypt = require('bcryptjs'); 
const app = express(); 

// --- CONFIGURAÇÃO (ORDEM CRUCIAL) ---

// 1. Tradutores de dados globais
app.use(express.json()); 
app.use(express.urlencoded({ extended: true })); 

// Middleware exclusivo para blindar a rota de Login contra interferências externas
const decodificadorFormulario = express.urlencoded({ extended: true });

// 2. Outros middlewares
app.use(express.static('public'));
app.set('view engine', 'ejs');

// 3. Configuração da Sessão
app.use(session({
    secret: 'chave-secreta-moveis-lf',
    resave: false,
    saveUninitialized: true,
    cookie: { maxAge: 5 * 24 * 60 * 60 * 1000 }
}));

// --- BANCO DE DADOS (Com Modo de Estabilidade) ---
const db = new sqlite3.Database('./sistema_moveis.db', (err) => {
    if (!err) {
        // Ativa o modo WAL para evitar o "Database is locked" na VPS
        db.run("PRAGMA journal_mode = WAL");
        db.run("PRAGMA busy_timeout = 5000");
    }
});

db.serialize(() => {
    db.run(`CREATE TABLE IF NOT EXISTS fornecedores (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT, cnpj TEXT, contato TEXT)`);
    db.run(`CREATE TABLE IF NOT EXISTS produtos (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT, preco REAL, estoque INTEGER, fornecedor_id INTEGER)`);
    db.run(`CREATE TABLE IF NOT EXISTS clientes (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, cpf TEXT, endereco TEXT, telefone TEXT)`);
    db.run(`CREATE TABLE IF NOT EXISTS despesas (id INTEGER PRIMARY KEY AUTOINCREMENT, descricao TEXT, valor REAL, vencimento DATE, status TEXT DEFAULT 'Pendente', fornecedor_id INTEGER, FOREIGN KEY (fornecedor_id) REFERENCES fornecedores(id))`);
    db.run(`CREATE TABLE IF NOT EXISTS vendas (
        id INTEGER PRIMARY KEY AUTOINCREMENT, 
        cliente TEXT, 
        produto_id INTEGER, 
        total REAL, 
        entrada REAL DEFAULT 0, 
        data DATE, 
        tipo TEXT, 
        garantia TEXT,
        FOREIGN KEY (produto_id) REFERENCES produtos(id)
    )`);
    db.run(`CREATE TABLE IF NOT EXISTS parcelas (id INTEGER PRIMARY KEY AUTOINCREMENT, venda_id INTEGER, valor REAL, vencimento DATE, status TEXT DEFAULT 'Pendente')`);
    db.run(`CREATE TABLE IF NOT EXISTS usuarios (id INTEGER PRIMARY KEY AUTOINCREMENT, nome TEXT NOT NULL, usuario TEXT UNIQUE NOT NULL, senha TEXT NOT NULL, nivel TEXT DEFAULT 'vendedor')`);

    // Criar Admin padrão se não existir
    db.get("SELECT COUNT(*) as total FROM usuarios", (err, row) => {
        if (row && row.total === 0) {
            const hash = bcrypt.hashSync('lf123', 10);
            db.run("INSERT INTO usuarios (nome, usuario, senha, nivel) VALUES (?, ?, ?, ?)", ['Admin', 'admin', hash, 'admin']);
        }
    });
});

// --- MIDDLEWARES ---
function verificarLogin(req, res, next) {
    if (req.session.usuarioLogado) return next();
    res.redirect('/login');
}

app.use((req, res, next) => {
    // Define a data de hoje globalmente
    res.locals.hoje = new Date().toISOString().split('T')[0];

    // GARANTIA: Se existir na sessão, manda para a tela. Se não, manda vazio.
    res.locals.userName = req.session.userName || null;
    res.locals.userNivel = req.session.userNivel || null;
    
    next();
});

// --- ROTAS DE AUTENTICAÇÃO ---
app.get('/login', (req, res) => res.render('login', { erro: null }));

// BINDAGEM DA ROTA BLINDADA: Injetamos o decodificador diretamente aqui
app.post('/login', decodificadorFormulario, (req, res) => {
    
    // --- TRAVA DE SEGURANÇA: Impede o crash por 'undefined' ---
    if (!req.body || !req.body.usuario || !req.body.senha) {
        return res.render('login', { 
            erro: 'Sessão expirada ou dados inválidos. Por favor, atualize a página (F5) e tente novamente.' 
        });
    }

    const { usuario, senha } = req.body;

    db.get("SELECT * FROM usuarios WHERE usuario = ?", [usuario], (err, user) => {
        if (err) {
            console.error("Erro no banco ao logar:", err.message);
            return res.render('login', { erro: 'Erro interno no servidor.' });
        }

        if (user && bcrypt.compareSync(senha, user.senha)) {
            req.session.usuarioLogado = true;
            req.session.userName = user.nome;
            req.session.userNivel = user.nivel;
            res.redirect('/');
        } else {
            res.render('login', { erro: 'Usuário ou senha incorretos!' });
        }
    });
});

app.get('/logout', (req, res) => {
    req.session.destroy();
    res.redirect('/login');
});

// --- A PARTIR DAQUI TODAS AS ROTAS PRECISAM DE LOGIN ---
app.use(verificarLogin);

// --- DASHBOARD ---
app.get('/', verificarLogin, (req, res) => {
    const hoje_data = new Date();
    const primeiroDiaMes = new Date(hoje_data.getFullYear(), hoje_data.getMonth(), 1).toISOString().split('T')[0];
    const ultimoDiaMes = new Date(hoje_data.getFullYear(), hoje_data.getMonth() + 1, 0).toISOString().split('T')[0];

    const { dataInicio, dataFim, status } = req.query;
    const inicio = dataInicio || primeiroDiaMes;
    const fim = dataFim || ultimoDiaMes;
    const filtroStatus = status || 'Todos';

    const sqlEntradas = "SELECT SUM(entrada) as total FROM vendas WHERE data BETWEEN ? AND ?";
    const sqlParcelasPagas = "SELECT SUM(valor) as total FROM parcelas WHERE status = 'Pago' AND vencimento BETWEEN ? AND ?";
    const sqlDespesasSoma = "SELECT SUM(valor) as total FROM despesas WHERE vencimento BETWEEN ? AND ?";
    const sqlAReceberPeriodo = "SELECT SUM(valor) as total FROM parcelas WHERE status = 'Pendente' AND vencimento BETWEEN ? AND ?";
    const sqlPendentesTotal = "SELECT SUM(valor) as total FROM parcelas WHERE status = 'Pendente'";
    const sqlAtrasados = "SELECT SUM(valor) as total FROM parcelas WHERE status = 'Pendente' AND vencimento < date('now')";
    const sqlGrafico = `SELECT COALESCE(f.nome, 'Geral') as fornecedor, SUM(d.valor) as total FROM despesas d LEFT JOIN fornecedores f ON d.fornecedor_id = f.id WHERE d.vencimento BETWEEN ? AND ? GROUP BY fornecedor`;
    
    let sqlListaDespesas = `SELECT d.*, f.nome as nome_fornecedor FROM despesas d LEFT JOIN fornecedores f ON d.fornecedor_id = f.id WHERE d.vencimento BETWEEN ? AND ?`;
    let paramsLista = [inicio, fim];
    if (filtroStatus !== 'Todos') { 
        sqlListaDespesas += " AND d.status = ?"; 
        paramsLista.push(filtroStatus); 
    }

    db.get(sqlEntradas, [inicio, fim], (err, ent) => {
        db.get(sqlParcelasPagas, [inicio, fim], (err, pagas) => {
            db.get(sqlDespesasSoma, [inicio, fim], (err, despTotal) => {
                db.get(sqlAReceberPeriodo, [inicio, fim], (err, recPeriodo) => {
                    db.get(sqlPendentesTotal, (err, totalP) => {
                        db.get(sqlAtrasados, (err, atraso) => {
                            db.all(sqlGrafico, [inicio, fim], (err, dadosGrafico) => {
                                db.all(sqlListaDespesas, paramsLista, (err, listaD) => {
                                    db.all("SELECT * FROM fornecedores ORDER BY nome ASC", (err, listaForn) => {
                                        
                                        const ganhos = (ent?.total || 0) + (pagas?.total || 0);
                                        const gastos = despTotal?.total || 0;

                                        res.render('index', {
                                            ganhos, 
                                            gastos, 
                                            lucro: ganhos - gastos, 
                                            aReceberPeriodo: recPeriodo?.total || 0,
                                            aReceber: totalP?.total || 0,
                                            atrasados: atraso?.total || 0, 
                                            despesas: listaD || [], 
                                            fornecedores: listaForn || [],
                                            grafico: dadosGrafico || [], 
                                            filtros: { inicio, fim, status: filtroStatus }
                                        });
                                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    });
});

// --- FINANCEIRO ---
app.get('/financeiro', (req, res) => {
    const { cliente, mes } = req.query;
    let sql = `SELECT p.*, v.cliente, c.telefone FROM parcelas p JOIN vendas v ON p.venda_id = v.id LEFT JOIN clientes c ON v.cliente = c.nome WHERE p.status = 'Pendente'`;
    const params = [];
    if (cliente) { sql += " AND v.cliente LIKE ?"; params.push(`%${cliente}%`); }
    if (mes) { sql += " AND p.vencimento LIKE ?"; params.push(`${mes}%`); }
    sql += " ORDER BY p.vencimento ASC";

    db.all(sql, params, (err, rows) => {
        res.render('financeiro', { parcelas: rows || [], filtroCliente: cliente || '', filtroMes: mes || '' });
    });
});

app.post('/parcelas/pagar/:id', (req, res) => {
    db.run("UPDATE parcelas SET status = 'Pago' WHERE id = ?", [req.params.id], () => res.redirect('/financeiro'));
});

// --- CLIENTES ---
app.get('/clientes', (req, res) => {
    db.all("SELECT * FROM clientes ORDER BY nome ASC", (err, rows) => res.render('clientes', { clientes: rows || [] }));
});

app.post('/clientes', (req, res) => {
    const { nome, cpf, endereco, telefone } = req.body;
    db.run("INSERT INTO clientes (nome, cpf, endereco, telefone) VALUES (?, ?, ?, ?)", [nome, cpf, endereco, telefone], () => res.redirect('/clientes'));
});

app.post('/clientes/excluir/:id', (req, res) => {
    db.run("DELETE FROM clientes WHERE id = ?", [req.params.id], () => res.redirect('/clientes'));
});

// --- VENDAS ---
app.get('/vendas', (req, res) => {
    const sqlVendas = `
        SELECT v.*, p.nome as nome_produto, vend.nome as nome_vendedor 
        FROM vendas v 
        LEFT JOIN produtos p ON v.produto_id = p.id 
        LEFT JOIN vendedores vend ON v.vendedor_id = vend.id
        ORDER BY v.id DESC LIMIT 50`;

    db.all(sqlVendas, (err, listaVendas) => {
        db.all("SELECT * FROM produtos WHERE estoque > 0 ORDER BY nome ASC", (err, listaProdutos) => {
            db.all("SELECT * FROM clientes ORDER BY nome ASC", (err, listaClientes) => {
                db.all("SELECT * FROM vendedores ORDER BY nome ASC", (err, listaVendedores) => {
                    res.render('vendas', { 
                        vendas: listaVendas || [], 
                        produtos: listaProdutos || [], 
                        clientes: listaClientes || [],
                        vendedores: listaVendedores || []
                    });
                });
            });
        });
    });
});

app.post('/vendas', (req, res) => {
    let { cliente, produto_id, total, entrada, tipo, parcelas, data_inicio, garantia, vendedor_id } = req.body;
    
    const valorTotal = parseFloat(total) || 0;
    const numParcelas = parseInt(parcelas) || 0;
    const idVendedorFinal = (vendedor_id === "" || !vendedor_id) ? null : vendedor_id;
    const valorEntrada = (tipo === 'A Vista') ? valorTotal : (parseFloat(entrada) || 0);

    db.get("SELECT estoque FROM produtos WHERE id = ?", [produto_id], (err, produto) => {
        if (err || !produto || produto.estoque <= 0) {
            return res.send("<script>alert('Sem estoque!'); window.history.back();</script>");
        }

        if (idVendedorFinal) {
            db.get("SELECT comissao_pct FROM vendedores WHERE id = ?", [idVendedorFinal], (err, v) => {
                salvarVenda(v ? v.comissao_pct : 1.5);
            });
        } else {
            salvarVenda(0);
        }

        function salvarVenda(pct) {
            const sql = `INSERT INTO vendas (cliente, produto_id, total, entrada, data, tipo, garantia, vendedor_id, vendedor_comissao_pct) 
                         VALUES (?, ?, ?, ?, date('now'), ?, ?, ?, ?)`;
            
            db.run(sql, [cliente, produto_id, valorTotal, valorEntrada, tipo, garantia, idVendedorFinal, pct], function(err) {
                if (err) return res.send("Erro ao salvar venda.");

                const vendaId = this.lastID;
                db.run("UPDATE produtos SET estoque = estoque - 1 WHERE id = ?", [produto_id]);

                if ((tipo === 'Parcelado' || tipo === 'Crediário') && numParcelas > 0) {
                    const valorParcela = (valorTotal - valorEntrada) / numParcelas;
                    let dataBase = data_inicio ? new Date(data_inicio + "T12:00:00") : new Date();

                    for (let i = 1; i <= numParcelas; i++) {
                        const vencimento = dataBase.toISOString().split('T')[0];
                        db.run("INSERT INTO parcelas (venda_id, numero, valor, vencimento, status) VALUES (?, ?, ?, ?, 'Pendente')", 
                            [vendaId, i, valorParcela, vencimento]);

                        dataBase.setMonth(dataBase.getMonth() + 1);
                    }
                }
                res.redirect('/vendas');
            });
        }
    });
});

// --- DESPESAS ---
app.post('/despesas', (req, res) => {
    const { descricao, valor, vencimento, fornecedor_id, parcelas } = req.body;
    const qtdParcelas = parseInt(parcelas) || 1;
    const valorParcela = parseFloat(valor) / qtdParcelas;

    for (let i = 0; i < qtdParcelas; i++) {
        let d = new Date(vencimento);
        d.setMonth(d.getMonth() + i);
        const descFinal = qtdParcelas > 1 ? `${descricao} (${i + 1}/${qtdParcelas})` : descricao;
        db.run("INSERT INTO despesas (descricao, valor, vencimento, fornecedor_id, status) VALUES (?, ?, ?, ?, 'Pendente')", 
        [descFinal, valorParcela, d.toISOString().split('T')[0], fornecedor_id || null]);
    }
    res.redirect('/');
});

app.post('/despesas/pagar/:id', (req, res) => {
    db.run("UPDATE despesas SET status = 'Pago' WHERE id = ?", [req.params.id], () => res.redirect('/'));
});

// --- PDF COMPONENTES ---
app.get('/recibo/:id', verificarLogin, (req, res) => {
    const sqlVenda = `
        SELECT v.*, p.nome as nome_produto, c.cpf as cpf_cliente, c.endereco as endereco_cliente, c.telefone as telefone_cliente
        FROM vendas v 
        LEFT JOIN produtos p ON v.produto_id = p.id 
        LEFT JOIN clientes c ON v.cliente = c.nome
        WHERE v.id = ?`;
    
    db.get(sqlVenda, [req.params.id], (err, v) => {
        if (err || !v) return res.send("Erro ao buscar dados da venda.");

        db.all("SELECT * FROM parcelas WHERE venda_id = ? ORDER BY vencimento ASC", [v.id], (err, parcs) => {
            const doc = new PDFDocument({ size: 'A4', margin: 40 });
            res.setHeader('Content-Type', 'application/pdf');
            doc.pipe(res);

            doc.rect(0, 0, 612, 100).fill('#2c3e50'); 
            doc.fillColor('#ffffff').fontSize(24).font('Helvetica-Bold').text('MÓVEIS LF', 40, 30);
            doc.fontSize(10).font('Helvetica').text('Móveis e Eletros - Qualidade para sua casa', 40, 60);
            doc.fontSize(9).text('CNPJ: 00.000.000/0001-00', 400, 35, { align: 'right' });
            doc.text('Endereço: Rua Principal, Centro - Sua Cidade', 400, 50, { align: 'right' });
            doc.text('Telefone: (49) 99999-9999', 400, 65, { align: 'right' });

            let yPos = 130;
            doc.fillColor('#2c3e50').fontSize(16).font('Helvetica-Bold').text(`RECIBO DE VENDA #${v.id}`, 40, yPos);
            doc.fontSize(10).fillColor('#7f8c8d').text(`Data da Venda: ${v.data.split('-').reverse().join('/')}`, 40, yPos + 20);
            yPos += 50;

            doc.rect(40, yPos, 530, 70).lineWidth(1).stroke('#bdc3c7');
            doc.fillColor('#2c3e50').fontSize(10).font('Helvetica-Bold').text('INFORMAÇÕES DO CLIENTE', 50, yPos + 10);
            doc.fillColor('#333').font('Helvetica').fontSize(11);
            doc.text(`Nome: ${v.cliente}`, 50, yPos + 30);
            doc.text(`CPF: ${v.cpf_cliente || '---'}`, 350, yPos + 30);
            doc.text(`Endereço: ${v.endereco_cliente || 'Não informado'}`, 50, yPos + 48);
            doc.text(`Tel: ${v.telefone_cliente || '---'}`, 350, yPos + 48);
            yPos += 90;

            doc.rect(40, yPos, 530, 20).fill('#ecf0f1');
            doc.fillColor('#2c3e50').font('Helvetica-Bold').fontSize(10);
            doc.text('DESCRIÇÃO DO PRODUTO', 50, yPos + 6);
            doc.text('FORMA PAGTO', 300, yPos + 6);
            doc.text('TOTAL', 480, yPos + 6, { align: 'right', width: 80 });
            
            yPos += 25;
            doc.fillColor('#333').font('Helvetica').fontSize(11);
            doc.text(v.nome_produto || 'Produto Diversos', 50, yPos);
            doc.text(v.tipo, 300, yPos);
            doc.font('Helvetica-Bold').text(`R$ ${v.total.toFixed(2)}`, 480, yPos, { align: 'right', width: 80 });
            
            yPos += 30;
            doc.rect(40, yPos, 530, 25).fill('#f9f9f9');
            doc.fillColor('#e67e22').font('Helvetica-Bold').fontSize(11);
            doc.text(`PRAZO DE GARANTIA: ${v.garantia || 'Consulte a loja'}`, 50, yPos + 7);
            
            yPos += 45;

            if (v.tipo === 'Parcelado' && parcs && parcs.length > 0) {
                doc.fillColor('#2c3e50').font('Helvetica-Bold').fontSize(10).text('CRONOGRAMA DE PAGAMENTO', 40, yPos);
                yPos += 15;
                doc.moveTo(40, yPos).lineTo(570, yPos).stroke('#bdc3c7');
                yPos += 10;

                parcs.forEach((p, i) => {
                    let currentY = yPos + (Math.floor(i / 2) * 20);
                    let currentX = (i % 2 === 0) ? 50 : 300;
                    doc.fontSize(9).fillColor('#333').font('Helvetica')
                       .text(`${i + 1}ª Parcela: R$ ${p.valor.toFixed(2)} - Venc: ${p.vencimento.split('-').reverse().join('/')}`, currentX, currentY);
                    if (i === parcs.length - 1) yPos = currentY + 30;
                });
            }

            yPos = Math.max(yPos, 450); 
            doc.rect(380, yPos, 190, 50).fill('#f9f9f9');
            doc.fillColor('#333').fontSize(10).font('Helvetica').text('Entrada:', 390, yPos + 10);
            doc.text(`R$ ${v.entrada.toFixed(2)}`, 480, yPos + 10, { align: 'right', width: 80 });
            doc.fontSize(12).font('Helvetica-Bold').text('VALOR TOTAL:', 390, yPos + 30);
            doc.text(`R$ ${v.total.toFixed(2)}`, 480, yPos + 30, { align: 'right', width: 80 });

            yPos = 700;
            doc.strokeColor('#bdc3c7').lineWidth(0.5);
            doc.moveTo(40, yPos).lineTo(250, yPos).stroke();
            doc.fontSize(9).fillColor('#7f8c8d').font('Helvetica').text(v.cliente, 40, yPos + 5, { width: 210, align: 'center' });
            doc.text('Assinatura do Cliente', 40, yPos + 18, { width: 210, align: 'center' });

            doc.moveTo(360, yPos).lineTo(570, yPos).stroke();
            doc.fontSize(9).text('MÓVEIS LF', 360, yPos + 5, { width: 210, align: 'center' });
            doc.text('Assinatura Responsável', 360, yPos + 18, { width: 210, align: 'center' });

            doc.fontSize(8).text('Obrigado pela preferência!', 0, 780, { align: 'center' });
            doc.end();
        });
    });
});

app.get('/relatorio-despesas', verificarLogin, (req, res) => {
    const { dataInicio, dataFim, status } = req.query;
    let sql = `SELECT d.*, f.nome as nome_fornecedor FROM despesas d LEFT JOIN fornecedores f ON d.fornecedor_id = f.id WHERE d.vencimento BETWEEN ? AND ?`;
    let params = [dataInicio, dataFim];
    if (status !== 'Todos') { sql += " AND d.status = ?"; params.push(status); }
    sql += " ORDER BY d.vencimento ASC";

    db.all(sql, params, (err, rows) => {
        if (err) return res.send("Erro no banco de dados.");

        const doc = new PDFDocument({ size: 'A4', margin: 30 });
        res.setHeader('Content-Type', 'application/pdf');
        doc.pipe(res);

        doc.rect(0, 0, 612, 80).fill('#2c3e50');
        doc.fillColor('#ffffff').fontSize(20).text('MÓVEIS LF - GESTÃO FINANCEIRA', 30, 25);
        doc.fontSize(10).text('RELATÓRIO DETALHADO DE DESPESAS', 30, 50);
        doc.fillColor('#ffffff').fontSize(9).text(`Período: ${dataInicio.split('-').reverse().join('/')} a ${dataFim.split('-').reverse().join('/')}`, 400, 30, { align: 'right' });
        doc.text(`Filtro Status: ${status}`, 400, 45, { align: 'right' });

        let yPos = 100;
        doc.fillColor('#2c3e50').fontSize(10);
        doc.text('VENCIMENTO', 35, yPos);
        doc.text('DESCRIÇÃO / CONTA', 110, yPos);
        doc.text('FORNECEDOR', 280, yPos);
        doc.text('STATUS', 430, yPos);
        doc.text('VALOR', 500, yPos, { align: 'right', width: 60 });
        
        yPos += 15;
        doc.moveTo(30, yPos).lineTo(565, yPos).stroke('#2c3e50');
        yPos += 10;

        let totalGeral = 0, totalPago = 0, totalPendente = 0, contador = 0;

        rows.forEach(item => {
            if (contador % 2 === 0) doc.rect(30, yPos - 2, 535, 18).fill('#f8f9fa');
            
            doc.fillColor('#333333').fontSize(9);
            doc.text(item.vencimento.split('-').reverse().join('/'), 35, yPos);
            doc.text(item.descricao.toUpperCase(), 110, yPos, { width: 160 });
            doc.text((item.nome_fornecedor || 'GERAL').toUpperCase(), 280, yPos, { width: 140 });
            
            const corStatus = item.status === 'Pago' ? '#198754' : '#dc3545';
            doc.fillColor(corStatus).text(item.status.toUpperCase(), 430, yPos);
            doc.fillColor('#000000').text(`R$ ${item.valor.toFixed(2)}`, 500, yPos, { align: 'right', width: 60 });

            totalGeral += item.valor;
            if (item.status === 'Pago') totalPago += item.valor;
            else totalPendente += item.valor;

            yPos += 18;
            contador++;
            if (yPos > 730) { doc.addPage(); yPos = 50; }
        });

        yPos += 20;
        if (yPos > 650) { doc.addPage(); yPos = 50; }

        doc.rect(340, yPos, 225, 80).fill('#f1f4f9');
        doc.fillColor('#2c3e50').fontSize(11).text('RESUMO DO PERÍODO', 350, yPos + 10);
        doc.fontSize(10).fillColor('#333');
        doc.text(`Total Pago:`, 350, yPos + 30);
        doc.fillColor('#198754').text(`R$ ${totalPago.toFixed(2)}`, 450, yPos + 30, { align: 'right', width: 100 });
        doc.text(`Total Pendente:`, 350, yPos + 45);
        doc.fillColor('#dc3545').text(`R$ ${totalPendente.toFixed(2)}`, 450, yPos + 45, { align: 'right', width: 100 });
        doc.fillColor('#000').font('Helvetica-Bold').text(`TOTAL GERAL:`, 350, yPos + 65);
        doc.text(`R$ ${totalGeral.toFixed(2)}`, 450, yPos + 65, { align: 'right', width: 100 });

        doc.fontSize(8).fillColor('#999').text(`Relatório gerado em ${new Date().toLocaleString()} por ${req.session.userName}`, 30, 780);
        doc.end();
    });
});

// --- PRODUTOS & FORNECEDORES ---
app.get('/produtos', (req, res) => {
    db.all("SELECT p.*, f.nome as forn FROM produtos p LEFT JOIN fornecedores f ON p.fornecedor_id = f.id", (err, rows) => {
        db.all("SELECT * FROM fornecedores", (err, forns) => res.render('produtos', { produtos: rows, fornecedores: forns }));
    });
});

app.post('/produtos', (req, res) => {
    const { nome, preco, estoque, fornecedor_id } = req.body;
    db.run("INSERT INTO produtos (nome, preco, estoque, fornecedor_id) VALUES (?, ?, ?, ?)", [nome, preco, estoque, fornecedor_id], () => res.redirect('/produtos'));
});

app.get('/fornecedores', (req, res) => {
    db.all("SELECT * FROM fornecedores ORDER BY nome ASC", (err, rows) => res.render('fornecedores', { fornecedores: rows || [] }));
});

app.post('/fornecedores', (req, res) => {
    const { nome, cnpj, contato } = req.body;
    db.run("INSERT INTO fornecedores (nome, cnpj, contato) VALUES (?, ?, ?)", [nome, cnpj, contato], () => res.redirect('/fornecedores'));
});

// --- USUÁRIOS ---
app.get('/usuarios', (req, res) => {
    if (req.session.userNivel && req.session.userNivel.toLowerCase() === 'admin') {
        db.all("SELECT id, nome, usuario, nivel FROM usuarios ORDER BY nome ASC", (err, rows) => {
            res.render('usuarios', { usuarios: rows || [] });
        });
    } else {
        const nivelEncontrado = req.session.userNivel || 'Nenhum';
        res.send(`<script>alert('Acesso negado! Seu nível é: ${nivelEncontrado}'); window.history.back();</script>`);
    }
});

app.post('/usuarios', (req, res) => {
    const { nome, usuario, senha, nivel } = req.body;
    const saltRounds = 10;
    bcrypt.hash(senha, saltRounds, (err, hash) => {
        db.run("INSERT INTO usuarios (nome, usuario, senha, nivel) VALUES (?, ?, ?, ?)", [nome, usuario, hash, nivel], (err) => {
            if (err) return res.send("Erro ao criar usuário (Login já existe).");
            res.redirect('/usuarios');
        });
    });
});

app.post('/usuarios/excluir/:id', (req, res) => {
    db.run("DELETE FROM usuarios WHERE id = ? AND usuario != 'admin'", [req.params.id], () => res.redirect('/usuarios'));
});

// --- EXCLUSÕES VARIADAS ---
app.post('/despesas/deletar/:id', verificarLogin, (req, res) => {
    db.run("DELETE FROM despesas WHERE id = ?", [req.params.id], () => res.redirect('/'));
});

app.post('/vendas/deletar/:id', verificarLogin, (req, res) => {
    const vendaId = req.params.id;
    db.get("SELECT produto_id FROM vendas WHERE id = ?", [vendaId], (err, venda) => {
        if (venda) db.run("UPDATE produtos SET estoque = estoque + 1 WHERE id = ?", [venda.produto_id]);
        db.run("DELETE FROM parcelas WHERE venda_id = ?", [vendaId], () => {
            db.run("DELETE FROM vendas WHERE id = ?", [vendaId], () => res.redirect('/vendas'));
        });
    });
});

// --- VENDEDORES & COMISSÕES ---
app.get('/vendedores', verificarLogin, (req, res) => {
    db.all("SELECT * FROM vendedores", [], (err, rows) => res.render('vendedores', { vendedores: rows }));
});

app.post('/vendedores/novo', verificarLogin, (req, res) => {
    const { nome, cpf, cargo, comissao_pct } = req.body;
    const pct = parseFloat(comissao_pct) || 1.5; 
    db.run("INSERT INTO vendedores (nome, cpf, cargo, comissao_pct) VALUES (?, ?, ?, ?)", [nome, cpf, cargo, pct], () => res.redirect('/vendedores'));
});

app.get('/comissoes', verificarLogin, (req, res) => {
    let mesFiltro = req.query.mes || new Date().toISOString().slice(0, 7);
    const sql = `
        SELECT 
            v.id AS id_vendedor, v.nome AS vendedor,
            IFNULL(f.comissao_pct, v.comissao_pct) AS comissao_usada,
            COUNT(vend.id) AS qtd_vendas, IFNULL(SUM(vend.total), 0) AS total_vendas,
            IFNULL(SUM(vend.total), 0) * (IFNULL(f.comissao_pct, v.comissao_pct) / 100.0) AS comissao_total
        FROM vendedores v
        LEFT JOIN fechamento_comissoes f ON v.id = f.vendedor_id AND f.mes = ?
        LEFT JOIN vendas vend ON v.id = vend.vendedor_id AND vend.data LIKE ?
        GROUP BY v.id ORDER BY total_vendas DESC`;

    db.all(sql, [mesFiltro, mesFiltro + '%'], (err, rows) => {
        let totalVendido = 0, totalComissao = 0;
        if (!err && rows) {
            rows.forEach(r => { totalVendido += r.total_vendas; totalComissao += r.comissao_total; });
        }
        db.all("SELECT id, nome FROM vendedores ORDER BY nome ASC", [], (err, listaVendedores) => {
            res.render('comissoes', { comissoes: rows || [], mes: mesFiltro, totalVendido, totalComissao, listaVendedores: listaVendedores || [] });
        });
    });
});

app.get('/comissoes/pdf/:id', verificarLogin, (req, res) => {
    const vendedorId = req.params.id;
    const mesFiltro = req.query.mes || new Date().toISOString().slice(0, 7);
    const sqlVendedor = `SELECT v.*, f.comissao_pct AS taxa_fechada FROM vendedores v LEFT JOIN fechamento_comissoes f ON v.id = f.vendedor_id AND f.mes = ? WHERE v.id = ?`;

    db.get(sqlVendedor, [mesFiltro, vendedorId], (err, vendedor) => {
        if (!vendedor) return res.send("Vendedor não encontrado.");
        const taxaAplicada = vendedor.taxa_fechada !== null ? vendedor.taxa_fechada : (vendedor.comissao_pct || 1.5);

        const sqlVendas = `SELECT v.data, v.cliente, p.nome as produto, v.total FROM vendas v LEFT JOIN produtos p ON v.produto_id = p.id WHERE v.vendedor_id = ? AND v.data LIKE ? ORDER BY v.data ASC`;
        db.all(sqlVendas, [vendedorId, mesFiltro + '%'], (err, vendas) => {
            const doc = new PDFDocument({ margin: 40, size: 'A4' });
            let filename = `Comissao_${vendedor.nome.replace(/\s/g, '_')}_${mesFiltro}.pdf`;
            res.setHeader('Content-disposition', 'attachment; filename=' + filename);
            res.setHeader('Content-type', 'application/pdf');

            doc.rect(40, 40, 515, 60).fill('#0d6efd');
            doc.fillColor('#ffffff').fontSize(20).font('Helvetica-Bold').text('MÓVEIS LF', 55, 55);
            doc.fontSize(11).font('Helvetica').text('RECIBO DE FECHAMENTO MENSAL', 55, 78);
            doc.fontSize(12).font('Helvetica-Bold').text(`Referência: ${mesFiltro.split('-').reverse().join('/')}`, 350, 65, { width: 190, align: 'right' });

            doc.rect(40, 115, 515, 65).fill('#f8f9fa').stroke('#dee2e6');
            doc.fillColor('#343a40').fontSize(10).font('Helvetica-Bold').text('DADOS DO COLABORADOR', 55, 125);
            doc.font('Helvetica').fontSize(10).text(`Nome: ${vendedor.nome.toUpperCase()}`, 55, 145);
            doc.text(`CPF: ${vendedor.cpf || 'Não informado'}`, 55, 160);
            doc.text(`Cargo: ${vendedor.cargo || 'Vendedor'}`, 300, 145);
            doc.text(`Comissão: ${taxaAplicada.toFixed(1)}%`, 300, 160);

            let y = 200;
            doc.rect(40, y, 515, 20).fill('#343a40');
            doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(9).text('DATA', 55, y + 6);
            doc.text('CLIENTE', 120, y + 6);
            doc.text('PRODUTO', 280, y + 6);
            doc.text('VALOR (R$)', 450, y + 6, { width: 95, align: 'right' });
            
            y += 25; doc.font('Helvetica').fontSize(9); let totalVendido = 0;
            vendas.forEach((v, idx) => {
                if (y > 720) { doc.addPage(); y = 50; }
                if (idx % 2 === 0) doc.rect(40, y - 4, 515, 18).fill('#f2f2f2');
                doc.fillColor('#333333').text(v.data.split('-').reverse().join('/'), 55, y);
                doc.text(v.cliente.substring(0, 30), 120, y);
                doc.text((v.produto || 'DIVERSOS').substring(0, 28), 280, y);
                doc.text(v.total.toFixed(2), 450, y, { width: 95, align: 'right' });
                totalVendido += v.total; y += 18;
            });

            y += 15; const valorComissao = totalVendido * (taxaAplicada / 100);
            doc.rect(285, y, 270, 75).fill('#e9ecef').stroke('#ced4da');
            doc.fillColor('#212529').font('Helvetica-Bold').fontSize(10).text('RESUMO FINANCEIRO', 295, y + 10);
            doc.font('Helvetica').text('Soma das Vendas:', 295, y + 30);
            doc.text(`R$ ${totalVendido.toFixed(2)}`, 430, y + 30, { width: 115, align: 'right' });
            doc.font('Helvetica-Bold').fontSize(12).fillColor('#198754').text(`COMISSÃO (${taxaAplicada.toFixed(1)}%):`, 295, y + 50);
            doc.text(`R$ ${valorComissao.toFixed(2)}`, 430, y + 50, { width: 115, align: 'right' });

            y += 130; if (y > 750) { doc.addPage(); y = 80; }
            doc.fillColor('#000000').font('Helvetica').fontSize(9);
            doc.moveTo(70, y).lineTo(250, y).stroke('#000000');
            doc.text('Assinatura / Empresa', 70, y + 10, { width: 180, align: 'center' });
            doc.moveTo(300, y).lineTo(480, y).stroke('#000000');
            doc.text(`Assinatura / ${vendedor.nome.split(' ')[0]}`, 300, y + 10, { width: 180, align: 'center' });
            doc.pipe(res); doc.end();
        });
    });
});

app.get('/vendedores/editar/:id', verificarLogin, (req, res) => {
    db.get("SELECT * FROM vendedores WHERE id = ?", [req.params.id], (err, row) => {
        if (!row) return res.redirect('/vendedores');
        res.render('vendedores_editar', { v: row });
    });
});

app.post('/vendedores/editar/:id', verificarLogin, (req, res) => {
    const { nome, cpf, cargo, comissao_pct } = req.body;
    db.run("UPDATE vendedores SET nome = ?, cpf = ?, cargo = ?, comissao_pct = ? WHERE id = ?", [nome, cpf, cargo, comissao_pct, req.params.id], () => res.redirect('/vendedores'));
});

app.post('/vendedores/ajustar-retroativo', verificarLogin, (req, res) => {
    const { vendedor_id, mes, nova_comissao } = req.body;
    const mesAtual = new Date().toISOString().slice(0, 7);

    if (mes >= mesAtual) {
        return res.send(`<script>alert('Acesso negado! Para alterar a comissão do mês atual, vá no menu Vendedores e edite o cadastro.'); window.location.href = '/comissoes';</script>`);
    }
    const taxaFormatada = parseFloat(nova_comissao.replace(',', '.'));
    db.run(`INSERT OR REPLACE INTO fechamento_comissoes (vendedor_id, mes, comissao_pct) VALUES (?, ?, ?)`, [vendedor_id, mes, taxaFormatada], () => res.redirect(`/comissoes?mes=${mes}`));
});

app.listen(3000, () => console.log("Servidor rodando em http://localhost:3000"));
