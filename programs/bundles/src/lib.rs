use anchor_lang::prelude::*;
use anchor_spl::token_interface::{
    self, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("BundLe1111111111111111111111111111111111111");

pub const MAX_EVENTS: usize = 5;
pub const MIN_EVENTS: usize = 2;
pub const SCALE: u64 = 1_000_000;

#[program]
pub mod bundles {
    use super::*;

    /// Create a joint outcome bundle for 2..=5 binary events with a curated correlation matrix.
    /// Verifies on-chain that the correlation matrix is symmetric & positive definite and that
    /// the Genz-priced `initial_bundle_price_micro` lies within Fréchet-Hoeffding bounds.
    pub fn create_bundle(
        ctx: Context<CreateBundle>,
        bundle_id: u64,
        cluster_id: u64,
        event_ids: [u64; MAX_EVENTS],
        event_count: u8,
        marginal_probs_micro: [u64; MAX_EVENTS],
        correlation_matrix: [[f64; MAX_EVENTS]; MAX_EVENTS],
        initial_bundle_price_micro: u64,
    ) -> Result<()> {
        let n = event_count as usize;
        require!(
            (MIN_EVENTS..=MAX_EVENTS).contains(&n),
            BundlesError::InvalidEventCount
        );
        validate_marginals_and_bounds(n, &marginal_probs_micro, initial_bundle_price_micro)?;
        validate_psd_matrix(n, &correlation_matrix)?;

        let bundle = &mut ctx.accounts.bundle;
        bundle.authority = ctx.accounts.authority.key();
        bundle.collateral_mint = ctx.accounts.collateral_mint.key();
        bundle.vault = ctx.accounts.vault.key();
        bundle.id = bundle_id;
        bundle.cluster_id = cluster_id;
        bundle.event_ids = event_ids;
        bundle.event_count = event_count;
        bundle.marginal_probs_micro = marginal_probs_micro;
        bundle.correlation_matrix = correlation_matrix;
        bundle.bundle_price_micro = initial_bundle_price_micro;
        bundle.total_shares = 0;
        bundle.status = BundleStatus::Active;
        bundle.resolved_all_yes = false;
        bundle.bump = ctx.bumps.bundle;

        emit!(BundlePricedEvent {
            bundle_id,
            cluster_id,
            bundle_price_micro: initial_bundle_price_micro,
            total_shares: 0,
        });
        Ok(())
    }

    /// Buy `shares` of the joint bundle (each share pays 1 USDC if ALL events resolve YES).
    pub fn buy_bundle(ctx: Context<TradeBundle>, shares: u64) -> Result<()> {
        require!(shares > 0, BundlesError::ZeroShares);
        let bundle = &mut ctx.accounts.bundle;
        require!(
            bundle.status == BundleStatus::Active,
            BundlesError::AlreadyResolved
        );

        let cost = shares
            .checked_mul(bundle.bundle_price_micro)
            .ok_or(BundlesError::MathOverflow)?;

        if cost > 0 {
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.trader_token.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.trader.to_account_info(),
            };
            let cpi_ctx = CpiContext::new(ctx.accounts.token_program.to_account_info(), cpi_accounts);
            token_interface::transfer_checked(
                cpi_ctx,
                cost,
                ctx.accounts.collateral_mint.decimals,
            )?;
        }

        let pos = &mut ctx.accounts.position;
        if pos.owner == Pubkey::default() {
            pos.owner = ctx.accounts.trader.key();
            pos.bundle = bundle.key();
            pos.bump = ctx.bumps.position;
        }
        pos.shares = pos.shares.checked_add(shares).ok_or(BundlesError::MathOverflow)?;
        pos.cost_basis_micro = pos
            .cost_basis_micro
            .checked_add(cost)
            .ok_or(BundlesError::MathOverflow)?;

        bundle.total_shares = bundle
            .total_shares
            .checked_add(shares)
            .ok_or(BundlesError::MathOverflow)?;

        emit!(BundleTradedEvent {
            bundle_id: bundle.id,
            trader: pos.owner,
            is_buy: true,
            shares,
            price_micro: bundle.bundle_price_micro,
            usdc_amount: cost,
        });
        Ok(())
    }

    /// Sell `shares` early before resolution at the current correlated joint price.
    pub fn sell_bundle(ctx: Context<TradeBundle>, shares: u64) -> Result<()> {
        require!(shares > 0, BundlesError::ZeroShares);
        let bundle = &mut ctx.accounts.bundle;
        require!(
            bundle.status == BundleStatus::Active,
            BundlesError::AlreadyResolved
        );

        let pos = &mut ctx.accounts.position;
        require!(pos.shares >= shares, BundlesError::InsufficientShares);

        let proceeds = shares
            .checked_mul(bundle.bundle_price_micro)
            .ok_or(BundlesError::MathOverflow)?;

        let id_bytes = bundle.id.to_le_bytes();
        let seeds: &[&[u8]] = &[
            b"bundle",
            bundle.authority.as_ref(),
            &id_bytes,
            &[bundle.bump],
        ];
        let signer = &[seeds];

        if proceeds > 0 {
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.trader_token.to_account_info(),
                authority: bundle.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                signer,
            );
            token_interface::transfer_checked(
                cpi_ctx,
                proceeds,
                ctx.accounts.collateral_mint.decimals,
            )?;
        }

        pos.shares -= shares;
        bundle.total_shares = bundle.total_shares.saturating_sub(shares);

        emit!(BundleTradedEvent {
            bundle_id: bundle.id,
            trader: pos.owner,
            is_buy: false,
            shares,
            price_micro: bundle.bundle_price_micro,
            usdc_amount: proceeds,
        });
        Ok(())
    }

    /// Admin / oracle-fed update of marginal probabilities, correlation matrix, and Genz joint price.
    pub fn update_correlation(
        ctx: Context<UpdateCorrelation>,
        new_marginal_probs_micro: [u64; MAX_EVENTS],
        new_matrix: [[f64; MAX_EVENTS]; MAX_EVENTS],
        new_bundle_price_micro: u64,
    ) -> Result<()> {
        let bundle = &mut ctx.accounts.bundle;
        require!(
            bundle.status == BundleStatus::Active,
            BundlesError::AlreadyResolved
        );
        let n = bundle.event_count as usize;
        validate_marginals_and_bounds(n, &new_marginal_probs_micro, new_bundle_price_micro)?;
        validate_psd_matrix(n, &new_matrix)?;

        bundle.marginal_probs_micro = new_marginal_probs_micro;
        bundle.correlation_matrix = new_matrix;
        bundle.bundle_price_micro = new_bundle_price_micro;

        emit!(BundlePricedEvent {
            bundle_id: bundle.id,
            cluster_id: bundle.cluster_id,
            bundle_price_micro: new_bundle_price_micro,
            total_shares: bundle.total_shares,
        });
        Ok(())
    }

    /// Admin-resolved settlement for the hackathon MVP: pays 1 USDC per share iff all events resolve YES.
    pub fn resolve_bundle(
        ctx: Context<ResolveBundle>,
        outcomes: [bool; MAX_EVENTS],
    ) -> Result<()> {
        let bundle = &mut ctx.accounts.bundle;
        require!(
            bundle.status == BundleStatus::Active,
            BundlesError::AlreadyResolved
        );
        let n = bundle.event_count as usize;
        let all_yes = outcomes[..n].iter().all(|&o| o);

        bundle.status = BundleStatus::Resolved;
        bundle.resolved_all_yes = all_yes;
        Ok(())
    }

    /// Claim 1 USDC per share if the resolved bundle finished ALL YES.
    pub fn claim_bundle_payout(ctx: Context<ClaimBundlePayout>) -> Result<()> {
        let bundle = &ctx.accounts.bundle;
        let pos = &mut ctx.accounts.position;
        require!(
            bundle.status == BundleStatus::Resolved,
            BundlesError::NotResolved
        );
        let shares = pos.shares;
        require!(shares > 0, BundlesError::InsufficientShares);

        let payout = if bundle.resolved_all_yes {
            shares.checked_mul(SCALE).ok_or(BundlesError::MathOverflow)?
        } else {
            0
        };

        if payout > 0 {
            let id_bytes = bundle.id.to_le_bytes();
            let seeds: &[&[u8]] = &[
                b"bundle",
                bundle.authority.as_ref(),
                &id_bytes,
                &[bundle.bump],
            ];
            let signer = &[seeds];
            let cpi_accounts = TransferChecked {
                from: ctx.accounts.vault.to_account_info(),
                mint: ctx.accounts.collateral_mint.to_account_info(),
                to: ctx.accounts.trader_token.to_account_info(),
                authority: bundle.to_account_info(),
            };
            let cpi_ctx = CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                cpi_accounts,
                signer,
            );
            token_interface::transfer_checked(
                cpi_ctx,
                payout,
                ctx.accounts.collateral_mint.decimals,
            )?;
        }

        pos.shares = 0;
        Ok(())
    }
}

fn validate_marginals_and_bounds(
    n: usize,
    marginals: &[u64; MAX_EVENTS],
    bundle_price_micro: u64,
) -> Result<()> {
    let mut min_p = SCALE;
    let mut sum_p: i128 = 0;
    for &p in &marginals[..n] {
        require!(p <= SCALE, BundlesError::InvalidProbability);
        if p < min_p {
            min_p = p;
        }
        sum_p += p as i128;
    }
    let lower_bound = (sum_p - ((n as i128 - 1) * (SCALE as i128))).max(0) as u64;
    require!(
        bundle_price_micro >= lower_bound && bundle_price_micro <= min_p,
        BundlesError::OutOfFrechetBounds
    );
    Ok(())
}

fn validate_psd_matrix(n: usize, corr: &[[f64; MAX_EVENTS]; MAX_EVENTS]) -> Result<()> {
    let mut l = [[0.0_f64; MAX_EVENTS]; MAX_EVENTS];
    for i in 0..n {
        require!((corr[i][i] - 1.0).abs() <= 1e-6, BundlesError::InvalidDiagonal);
        for j in 0..=i {
            let val = corr[i][j];
            require!(
                (-1.0..=1.0).contains(&val) && !val.is_nan(),
                BundlesError::InvalidCorrelation
            );
            require!(
                (val - corr[j][i]).abs() <= 1e-6,
                BundlesError::NonSymmetricMatrix
            );
            let mut sum = 0.0;
            for k in 0..j {
                sum += l[i][k] * l[j][k];
            }
            if i == j {
                let diag = corr[i][i] - sum;
                require!(diag > 1e-10, BundlesError::NotPositiveDefinite);
                l[i][j] = diag.sqrt();
            } else {
                l[i][j] = (corr[i][j] - sum) / l[j][j];
            }
        }
    }
    Ok(())
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, Eq)]
pub enum BundleStatus {
    Active,
    Resolved,
}

#[account]
pub struct Bundle {
    pub authority: Pubkey,
    pub collateral_mint: Pubkey,
    pub vault: Pubkey,
    pub id: u64,
    pub cluster_id: u64,
    pub event_ids: [u64; MAX_EVENTS],
    pub event_count: u8,
    pub marginal_probs_micro: [u64; MAX_EVENTS],
    pub correlation_matrix: [[f64; MAX_EVENTS]; MAX_EVENTS],
    pub bundle_price_micro: u64,
    pub total_shares: u64,
    pub status: BundleStatus,
    pub resolved_all_yes: bool,
    pub bump: u8,
}

#[account]
pub struct BundlePosition {
    pub owner: Pubkey,
    pub bundle: Pubkey,
    pub shares: u64,
    pub cost_basis_micro: u64,
    pub bump: u8,
}

#[derive(Accounts)]
#[instruction(bundle_id: u64)]
pub struct CreateBundle<'info> {
    #[account(mut)]
    pub authority: Signer<'info>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init,
        payer = authority,
        space = 8 + 32*3 + 8*2 + 8*5 + 1 + 8*5 + 8*25 + 8 + 8 + 1 + 1 + 1,
        seeds = [b"bundle", authority.key().as_ref(), &bundle_id.to_le_bytes()],
        bump
    )]
    pub bundle: Account<'info, Bundle>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct TradeBundle<'info> {
    #[account(mut)]
    pub trader: Signer<'info>,
    #[account(mut, has_one = collateral_mint, has_one = vault)]
    pub bundle: Account<'info, Bundle>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(
        init_if_needed,
        payer = trader,
        space = 8 + 32*2 + 8*2 + 1,
        seeds = [b"bundle_pos", bundle.key().as_ref(), trader.key().as_ref()],
        bump
    )]
    pub position: Account<'info, BundlePosition>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdateCorrelation<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub bundle: Account<'info, Bundle>,
}

#[derive(Accounts)]
pub struct ResolveBundle<'info> {
    pub authority: Signer<'info>,
    #[account(mut, has_one = authority)]
    pub bundle: Account<'info, Bundle>,
}

#[derive(Accounts)]
pub struct ClaimBundlePayout<'info> {
    pub trader: Signer<'info>,
    #[account(has_one = collateral_mint, has_one = vault)]
    pub bundle: Account<'info, Bundle>,
    pub collateral_mint: InterfaceAccount<'info, Mint>,
    #[account(mut, has_one = bundle, constraint = position.owner == trader.key())]
    pub position: Account<'info, BundlePosition>,
    #[account(mut)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut)]
    pub trader_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[event]
pub struct BundlePricedEvent {
    pub bundle_id: u64,
    pub cluster_id: u64,
    pub bundle_price_micro: u64,
    pub total_shares: u64,
}

#[event]
pub struct BundleTradedEvent {
    pub bundle_id: u64,
    pub trader: Pubkey,
    pub is_buy: bool,
    pub shares: u64,
    pub price_micro: u64,
    pub usdc_amount: u64,
}

#[error_code]
pub enum BundlesError {
    #[msg("Bundle must include between 2 and 5 binary events.")]
    InvalidEventCount,
    #[msg("Marginal probability must be in [0, 1_000_000].")]
    InvalidProbability,
    #[msg("Bundle price violates Fréchet-Hoeffding probability bounds.")]
    OutOfFrechetBounds,
    #[msg("Correlation matrix diagonal must be 1.0.")]
    InvalidDiagonal,
    #[msg("Correlation value must be in [-1.0, 1.0].")]
    InvalidCorrelation,
    #[msg("Correlation matrix must be symmetric.")]
    NonSymmetricMatrix,
    #[msg("Correlation matrix must be positive definite.")]
    NotPositiveDefinite,
    #[msg("Share count must be greater than zero.")]
    ZeroShares,
    #[msg("Insufficient bundle shares.")]
    InsufficientShares,
    #[msg("Bundle is already resolved.")]
    AlreadyResolved,
    #[msg("Bundle is not resolved yet.")]
    NotResolved,
    #[msg("Arithmetic overflow.")]
    MathOverflow,
}
