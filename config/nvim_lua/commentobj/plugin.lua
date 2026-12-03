-- プラグイン化したときの plugin/commentobj.lua。今は config/nvim_lua/init.lua から読む。
if vim.g.loaded_commentobj then return end
vim.g.loaded_commentobj = true

-- 既定のキーは無い。<Plug> を好きなキーに割り当てる:
--   vim.keymap.set({ 'x', 'o' }, 'ic', '<Plug>(commentobj-inner)')
--   vim.keymap.set({ 'x', 'o' }, 'ac', '<Plug>(commentobj-around)')
--   vim.keymap.set({ 'x', 'o' }, 'aC', '<Plug>(commentobj-around-big)')
vim.keymap.set({ 'x', 'o' }, '<Plug>(commentobj-inner)', function ()
    require 'commentobj'.select 'inner'
end, { desc = 'Inner of the comment' })
vim.keymap.set({ 'x', 'o' }, '<Plug>(commentobj-around)', function ()
    require 'commentobj'.select 'around'
end, { desc = 'Around the comment' })
vim.keymap.set({ 'x', 'o' }, '<Plug>(commentobj-around-big)', function ()
    require 'commentobj'.select 'around-big'
end, { desc = 'Around the comment with surrounding whitespace' })
