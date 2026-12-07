# rsplug を gh のトークン付きで動かす (files/rsplug-gh。非公開のリポジトリを取るため)。
function rsplug --wraps rsplug --description 'rsplug (gh のトークン付き)'
    sh ~/.config/mise/files/rsplug-gh $argv
end
